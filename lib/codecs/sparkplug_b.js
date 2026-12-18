'use strict';

/**
 * Sparkplug B codec (docs/protocol-format.md §4).
 *
 * Options:
 * - `compression`: `none` (default) | `gzip` | `auto`.
 *   Encode: `gzip` gzips the whole serialized payload (what NF's legacy
 *   `proto+gzip` / `json+gzip` formats do); `none` and `auto` do not compress.
 *   Decode: `none` takes bytes as-is; `gzip` requires gzip bytes; `auto`
 *   gunzips when the gzip magic is present. With `gzip` or `auto`, the Tahu
 *   envelope convention (`uuid: "SPBV1.0_COMPRESSED"`, compressed `body`,
 *   `algorithm` metric GZIP|DEFLATE) is unwrapped too.
 * - `format`: `protobuf` (default) | `json`. `json` is the protojson form used
 *   by NF's legacy SPARKPLUG_PAYLOAD_FORMAT=json (camelCase field names,
 *   64-bit integers as decimal strings, bytes as base64).
 *
 * Messages on `spBv1.0/STATE/...` topics are JSON (Sparkplug 3.0) or a bare
 * `ONLINE`/`OFFLINE` string (2.2), not protobuf. When `{topic}` is passed and
 * names a STATE topic, the codec decodes/encodes JSON (falling back to text).
 *
 * Canonical tree:
 *   {timestamp, seq, uuid, body, metrics: [{name, alias, timestamp, datatype,
 *    datatype_name, value, is_null, is_historical, is_transient, properties,
 *    metadata?}]}
 * Absent optional scalars are `null`; absent properties are `{}`; `metadata`
 * appears only when present on the wire.
 */

const path = require('path');
const zlib = require('zlib');
const protobuf = require('protobufjs');
const { codecError, toBuffer, isGzip } = require('./util');

const Long = protobuf.util.Long;

/** Sparkplug B datatype codes (spec 3.0 §6.4.16). */
const DATATYPES = Object.freeze({
  Unknown: 0,
  Int8: 1,
  Int16: 2,
  Int32: 3,
  Int64: 4,
  UInt8: 5,
  UInt16: 6,
  UInt32: 7,
  UInt64: 8,
  Float: 9,
  Double: 10,
  Boolean: 11,
  String: 12,
  DateTime: 13,
  Text: 14,
  UUID: 15,
  DataSet: 16,
  Bytes: 17,
  File: 18,
  Template: 19,
  PropertySet: 20,
  PropertySetList: 21,
  Int8Array: 22,
  Int16Array: 23,
  Int32Array: 24,
  Int64Array: 25,
  UInt8Array: 26,
  UInt16Array: 27,
  UInt32Array: 28,
  UInt64Array: 29,
  FloatArray: 30,
  DoubleArray: 31,
  BooleanArray: 32,
  StringArray: 33,
  DateTimeArray: 34,
});

const DATATYPE_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(DATATYPES).map(([k, v]) => [v, k])),
);
const NAME_LOOKUP = Object.fromEntries(Object.entries(DATATYPES).map(([k, v]) => [k.toLowerCase(), v]));

/** Bit widths / signedness for ≤32-bit integer types. */
const SMALL_INT = {
  1: { bits: 8, signed: true },
  2: { bits: 16, signed: true },
  3: { bits: 32, signed: true },
  5: { bits: 8, signed: false },
  6: { bits: 16, signed: false },
  7: { bits: 32, signed: false },
};

/** Array types: element size and kind. */
const ARRAY_TYPES = {
  22: { size: 1, kind: 'int', read: 'readInt8', write: 'writeInt8', elem: 1 },
  23: { size: 2, kind: 'int', read: 'readInt16LE', write: 'writeInt16LE', elem: 2 },
  24: { size: 4, kind: 'int', read: 'readInt32LE', write: 'writeInt32LE', elem: 3 },
  25: { size: 8, kind: 'int64', signed: true, elem: 4 },
  26: { size: 1, kind: 'int', read: 'readUInt8', write: 'writeUInt8', elem: 5 },
  27: { size: 2, kind: 'int', read: 'readUInt16LE', write: 'writeUInt16LE', elem: 6 },
  28: { size: 4, kind: 'int', read: 'readUInt32LE', write: 'writeUInt32LE', elem: 7 },
  29: { size: 8, kind: 'int64', signed: false, elem: 8 },
  30: { size: 4, kind: 'float', read: 'readFloatLE', write: 'writeFloatLE', elem: 9 },
  31: { size: 8, kind: 'float', read: 'readDoubleLE', write: 'writeDoubleLE', elem: 10 },
  32: { kind: 'bool' },
  33: { kind: 'string' },
  34: { size: 8, kind: 'int64', signed: true, elem: 13 },
};

let ROOT = null;
function types() {
  if (!ROOT) {
    ROOT = protobuf.loadSync(path.join(__dirname, 'sparkplug_b.proto'));
    ROOT.resolveAll();
  }
  const P = ROOT.lookupType('org.eclipse.tahu.protobuf.Payload');
  return { Payload: P };
}

/**
 * Resolve a datatype given as a code, numeric string or name.
 * @param {number|string|null|undefined} dt
 * @returns {number|null}
 */
function resolveDatatype(dt) {
  if (dt === null || dt === undefined || dt === '') return null;
  if (typeof dt === 'number') {
    if (Number.isInteger(dt) && dt >= 0) return dt;
    throw codecError('E_ENCODE', `invalid Sparkplug datatype ${dt}`);
  }
  if (typeof dt === 'string') {
    if (/^\d+$/.test(dt)) return Number(dt);
    const code = NAME_LOOKUP[dt.toLowerCase()];
    if (code !== undefined) return code;
  }
  throw codecError('E_ENCODE', `unknown Sparkplug datatype '${dt}'`);
}

// ---------------------------------------------------------------- numbers

/** Shortest decimal that round-trips through float32. */
function shortestFloat32(x) {
  if (!Number.isFinite(x) || x === 0) return x;
  for (let p = 1; p <= 9; p++) {
    const y = Number(x.toPrecision(p));
    if (Math.fround(y) === x) return y;
  }
  return x;
}

/** @returns {number|string} */
function longToJs(v, signed) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v;
  }
  let l = Long.isLong(v) ? v : Long.fromValue(v);
  l = signed ? l.toSigned() : l.toUnsigned();
  const s = l.toString();
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : s;
}

/**
 * Convert a JS value into a 64-bit Long (unsigned on the wire).
 * @param {*} v
 * @param {boolean} signed  whether negative values are allowed (two's complement)
 * @param {string} what
 */
function jsToLong(v, signed, what) {
  let l;
  if (Long.isLong(v)) l = v;
  else if (typeof v === 'bigint') l = Long.fromString(v.toString(), false);
  else if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw codecError('E_ENCODE', `${what}: ${v} is not a finite number`);
    l = Long.fromNumber(Math.round(v), false);
  } else if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) {
    const s = v.trim();
    if (!signed && s.startsWith('-')) throw codecError('E_ENCODE', `${what}: negative value ${s} for unsigned type`);
    l = s.startsWith('-') ? Long.fromString(s, false) : Long.fromString(s, true);
  } else if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
    l = Long.fromNumber(Math.round(Number(v)), false);
  } else if (typeof v === 'boolean') {
    l = Long.fromNumber(v ? 1 : 0, false);
  } else {
    throw codecError('E_ENCODE', `${what}: cannot convert ${JSON.stringify(v)} to a 64-bit integer`);
  }
  if (!signed && !l.unsigned && l.isNegative()) throw codecError('E_ENCODE', `${what}: negative value for unsigned type`);
  return l.toUnsigned();
}

function toNumber(v, what) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const t = v.trim();
    if (t === 'NaN') return NaN;
    if (t === 'Infinity' || t === '+Infinity') return Infinity;
    if (t === '-Infinity') return -Infinity;
    const n = Number(t);
    if (!Number.isNaN(n)) return n;
  }
  throw codecError('E_ENCODE', `${what}: ${JSON.stringify(v)} is not a number`);
}

function toBool(v, what) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(t)) return true;
    if (['false', '0', 'off', 'no', ''].includes(t)) return false;
  }
  throw codecError('E_ENCODE', `${what}: ${JSON.stringify(v)} is not a boolean`);
}

function toMs(v, what) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return Math.round(v);
  if (typeof v === 'string') {
    if (/^\s*-?\d+\s*$/.test(v)) return Number(v);
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  if (Long.isLong(v) || typeof v === 'bigint') return Number(v.toString());
  throw codecError('E_ENCODE', `${what}: ${JSON.stringify(v)} is not a time`);
}

function toBytes(v, what) {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === 'string') return Buffer.from(v, 'base64');
  if (v && typeof v === 'object' && typeof v.base64 === 'string') return Buffer.from(v.base64, 'base64');
  if (Array.isArray(v) && v.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) return Buffer.from(v);
  throw codecError('E_ENCODE', `${what}: expected base64 string or bytes`);
}

function smallIntEncode(v, dt, what) {
  const { bits, signed } = SMALL_INT[dt];
  let n = toNumber(v, what);
  if (!Number.isFinite(n)) throw codecError('E_ENCODE', `${what}: ${n} is not finite`);
  n = Math.round(n);
  const min = signed ? -(2 ** (bits - 1)) : 0;
  const max = signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
  if (n < min || n > max) throw codecError('E_ENCODE', `${what}: ${n} out of range for ${DATATYPE_NAMES[dt]}`);
  return n >>> 0; // signed values: 32-bit two's complement, as Tahu and NF's Go encoder do
}

function smallIntDecode(raw, dt) {
  const spec = SMALL_INT[dt];
  if (!spec) return raw >>> 0;
  if (!spec.signed) return raw >>> 0;
  let n = raw | 0; // 32-bit two's complement
  // Some producers write 8/16-bit two's complement (e.g. 0xFF for -1).
  if (spec.bits < 32 && n >= 2 ** (spec.bits - 1) && n < 2 ** spec.bits) n -= 2 ** spec.bits;
  return n;
}

// ---------------------------------------------------------------- arrays

function decodeArray(dt, buf) {
  const spec = ARRAY_TYPES[dt];
  const b = Buffer.from(buf);
  if (spec.kind === 'bool') {
    if (b.length < 4) return [];
    const count = b.readUInt32LE(0);
    const out = [];
    for (let i = 0; i < count; i++) {
      const byte = b[4 + (i >> 3)];
      out.push(((byte >> (7 - (i & 7))) & 1) === 1);
    }
    return out;
  }
  if (spec.kind === 'string') {
    const out = [];
    let start = 0;
    for (let i = 0; i < b.length; i++) {
      if (b[i] === 0) {
        out.push(b.toString('utf8', start, i));
        start = i + 1;
      }
    }
    if (start < b.length) out.push(b.toString('utf8', start));
    return out;
  }
  const out = [];
  for (let off = 0; off + spec.size <= b.length; off += spec.size) {
    if (spec.kind === 'int64') {
      const big = spec.signed ? b.readBigInt64LE(off) : b.readBigUInt64LE(off);
      const n = Number(big);
      out.push(Number.isSafeInteger(n) ? n : big.toString());
    } else if (spec.kind === 'float' && spec.size === 4) {
      out.push(shortestFloat32(b.readFloatLE(off)));
    } else {
      out.push(b[spec.read](off));
    }
  }
  return out;
}

function encodeArray(dt, arr, what) {
  const spec = ARRAY_TYPES[dt];
  if (!Array.isArray(arr)) throw codecError('E_ENCODE', `${what}: ${DATATYPE_NAMES[dt]} needs an array`);
  if (spec.kind === 'bool') {
    const b = Buffer.alloc(4 + Math.ceil(arr.length / 8));
    b.writeUInt32LE(arr.length, 0);
    arr.forEach((v, i) => {
      if (toBool(v, what)) b[4 + (i >> 3)] |= 1 << (7 - (i & 7));
    });
    return b;
  }
  if (spec.kind === 'string') {
    return Buffer.concat(arr.map((s) => Buffer.concat([Buffer.from(String(s), 'utf8'), Buffer.from([0])])));
  }
  const b = Buffer.alloc(spec.size * arr.length);
  arr.forEach((v, i) => {
    const off = i * spec.size;
    if (spec.kind === 'int64') {
      const val = dt === 34 ? toMs(v, what) : v;
      let big;
      try {
        big = BigInt(typeof val === 'number' ? Math.round(val) : String(val).trim());
      } catch {
        throw codecError('E_ENCODE', `${what}: ${JSON.stringify(v)} is not an integer`);
      }
      if (spec.signed) b.writeBigInt64LE(big, off);
      else b.writeBigUInt64LE(big, off);
    } else if (spec.kind === 'float') {
      b[spec.write](toNumber(v, what), off);
    } else {
      const n = SMALL_INT[spec.elem] ? (smallIntEncode(v, spec.elem, what), Math.round(toNumber(v, what))) : v;
      b[spec.write](n, off);
    }
  });
  return b;
}

// ---------------------------------------------------------------- decode

/**
 * Decode the `value` oneof of a Metric / DataSetValue / Parameter / PropertyValue.
 * @param {number|null} dt
 * @param {object} msg  protobufjs message (camelCase fields)
 */
function decodeValue(dt, msg) {
  const field = msg.value; // virtual oneof getter: name of the set field
  if (!field) return null;
  const raw = msg[field];
  switch (field) {
    case 'intValue':
      if (dt === 4 || dt === 13) return raw | 0;
      if (dt === 8) return raw >>> 0;
      return smallIntDecode(raw, dt);
    case 'longValue':
      if (dt === 8 || dt === 5 || dt === 6 || dt === 7) return longToJs(raw, false);
      if (dt === 4 || dt === 13 || dt === 1 || dt === 2 || dt === 3) return longToJs(raw, true);
      return longToJs(raw, false);
    case 'floatValue':
      return shortestFloat32(raw);
    case 'doubleValue':
      return raw;
    case 'booleanValue':
      return raw;
    case 'stringValue':
      return raw;
    case 'bytesValue':
      if (ARRAY_TYPES[dt]) return decodeArray(dt, raw);
      return Buffer.from(raw).toString('base64');
    case 'datasetValue':
      return decodeDataSet(raw);
    case 'templateValue':
      return decodeTemplate(raw);
    case 'propertysetValue':
      return decodePropertySet(raw);
    case 'propertysetsValue':
      return (raw.propertyset || []).map(decodePropertySet);
    case 'extensionValue':
      return null;
    default:
      return null;
  }
}

function has(msg, key) {
  return Object.prototype.hasOwnProperty.call(msg, key) && msg[key] !== null && msg[key] !== undefined;
}

function decodePropertySet(ps) {
  const out = {};
  const keys = ps.keys || [];
  const values = ps.values || [];
  keys.forEach((k, i) => {
    const pv = values[i];
    if (!pv) {
      out[k] = null;
      return;
    }
    out[k] = pv.isNull ? null : decodeValue(has(pv, 'type') ? pv.type : null, pv);
  });
  return out;
}

function decodeDataSet(ds) {
  const types = (ds.types || []).map(Number);
  return {
    num_of_columns: has(ds, 'numOfColumns') ? longToJs(ds.numOfColumns, false) : (ds.columns || []).length,
    columns: ds.columns || [],
    types,
    rows: (ds.rows || []).map((row) =>
      (row.elements || []).map((el, i) => decodeValue(types[i] ?? null, el)),
    ),
  };
}

function decodeTemplate(t) {
  return {
    version: has(t, 'version') ? t.version : null,
    template_ref: has(t, 'templateRef') ? t.templateRef : null,
    is_definition: !!t.isDefinition,
    metrics: (t.metrics || []).map(decodeMetric),
    parameters: (t.parameters || []).map((p) => {
      const type = has(p, 'type') ? p.type : null;
      return {
        name: has(p, 'name') ? p.name : null,
        type,
        type_name: type === null ? null : DATATYPE_NAMES[type] || null,
        value: decodeValue(type, p),
      };
    }),
  };
}

const METADATA_FIELDS = [
  ['isMultiPart', 'is_multi_part'],
  ['contentType', 'content_type'],
  ['size', 'size'],
  ['seq', 'seq'],
  ['fileName', 'file_name'],
  ['fileType', 'file_type'],
  ['md5', 'md5'],
  ['description', 'description'],
];

function decodeMetric(m) {
  const dt = has(m, 'datatype') ? m.datatype : null;
  const isNull = !!m.isNull;
  /** @type {Record<string, any>} */
  const out = {
    name: has(m, 'name') ? m.name : null,
    alias: has(m, 'alias') ? longToJs(m.alias, false) : null,
    timestamp: has(m, 'timestamp') ? longToJs(m.timestamp, false) : null,
    datatype: dt,
    datatype_name: dt === null ? null : DATATYPE_NAMES[dt] || null,
    value: isNull ? null : decodeValue(dt, m),
    is_null: isNull,
    is_historical: !!m.isHistorical,
    is_transient: !!m.isTransient,
    properties: m.properties ? decodePropertySet(m.properties) : {},
  };
  if (m.metadata) {
    const md = {};
    for (const [pb, key] of METADATA_FIELDS) {
      if (has(m.metadata, pb)) md[key] = pb === 'size' || pb === 'seq' ? longToJs(m.metadata[pb], false) : m.metadata[pb];
    }
    out.metadata = md;
  }
  return out;
}

function decodePayloadMessage(p) {
  return {
    timestamp: has(p, 'timestamp') ? longToJs(p.timestamp, false) : null,
    seq: has(p, 'seq') ? longToJs(p.seq, false) : null,
    uuid: has(p, 'uuid') ? p.uuid : null,
    body: has(p, 'body') && p.body.length ? Buffer.from(p.body).toString('base64') : null,
    metrics: (p.metrics || []).map(decodeMetric),
  };
}

// ---------------------------------------------------------------- encode

function inferDatatype(v, what) {
  if (typeof v === 'boolean') return 11;
  if (typeof v === 'number') return Number.isInteger(v) ? 4 : 10;
  if (typeof v === 'bigint') return 4;
  if (typeof v === 'string') return 12;
  if (v instanceof Date) return 13;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return 17;
  if (Array.isArray(v)) {
    if (v.length && v.every((x) => typeof x === 'boolean')) return 32;
    if (v.length && v.every((x) => typeof x === 'string')) return 33;
    if (v.length && v.every((x) => Number.isInteger(x))) return 25;
    if (v.length && v.every((x) => typeof x === 'number')) return 31;
    throw codecError('E_ENCODE', `${what}: cannot infer a datatype for this array; set datatype`);
  }
  if (v && typeof v === 'object') {
    if (Array.isArray(v.rows) || Array.isArray(v.columns)) return 16;
    if (Array.isArray(v.metrics)) return 19;
    if (typeof v.base64 === 'string') return 17;
  }
  throw codecError('E_ENCODE', `${what}: cannot infer a datatype for ${JSON.stringify(v)}; set datatype`);
}

/**
 * Set the oneof value on `target` (plain object, camelCase) for datatype dt.
 * @param {object} target
 * @param {number} dt
 * @param {*} v
 * @param {string} what
 * @param {'metric'|'scalar'|'property'} where  which oneof members are available
 */
function encodeValue(target, dt, v, what, where) {
  if (SMALL_INT[dt]) {
    target.intValue = smallIntEncode(v, dt, what);
    return;
  }
  switch (dt) {
    case 4:
      target.longValue = jsToLong(v, true, what);
      return;
    case 8:
      target.longValue = jsToLong(v, false, what);
      return;
    case 9:
      target.floatValue = toNumber(v, what);
      return;
    case 10:
      target.doubleValue = toNumber(v, what);
      return;
    case 11:
      target.booleanValue = toBool(v, what);
      return;
    case 12:
    case 14:
    case 15:
      target.stringValue = typeof v === 'string' ? v : v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v);
      return;
    case 13:
      target.longValue = jsToLong(toMs(v, what), true, what);
      return;
    default:
      break;
  }
  if (where === 'metric') {
    if (dt === 17 || dt === 18) {
      target.bytesValue = toBytes(v, what);
      return;
    }
    if (ARRAY_TYPES[dt]) {
      target.bytesValue = encodeArray(dt, v, what);
      return;
    }
    if (dt === 16) {
      target.datasetValue = encodeDataSet(v, what);
      return;
    }
    if (dt === 19) {
      target.templateValue = encodeTemplate(v, what);
      return;
    }
  }
  if (where === 'property') {
    if (dt === 20) {
      target.propertysetValue = encodePropertySet(v, what);
      return;
    }
    if (dt === 21) {
      if (!Array.isArray(v)) throw codecError('E_ENCODE', `${what}: PropertySetList needs an array`);
      target.propertysetsValue = { propertyset: v.map((x, i) => encodePropertySet(x, `${what}[${i}]`)) };
      return;
    }
  }
  throw codecError('E_ENCODE', `${what}: datatype ${DATATYPE_NAMES[dt] || dt} is not supported here`);
}

function inferPropertyType(v, what) {
  if (v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v)) return 20;
  if (Array.isArray(v) && v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) return 21;
  if (typeof v === 'boolean') return 11;
  if (typeof v === 'number') return Number.isInteger(v) ? 4 : 10;
  if (typeof v === 'bigint') return 4;
  if (typeof v === 'string') return 12;
  throw codecError('E_ENCODE', `${what}: cannot encode property value ${JSON.stringify(v)}`);
}

function encodePropertySet(obj, what) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw codecError('E_ENCODE', `${what}: properties must be an object`);
  }
  const keys = [];
  const values = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    keys.push(k);
    if (v === null) {
      values.push({ type: 12, isNull: true });
      continue;
    }
    const type = inferPropertyType(v, `${what}.${k}`);
    const pv = { type };
    encodeValue(pv, type, v, `${what}.${k}`, 'property');
    values.push(pv);
  }
  return { keys, values };
}

function encodeDataSet(ds, what) {
  if (!ds || typeof ds !== 'object') throw codecError('E_ENCODE', `${what}: DataSet must be an object`);
  const rowsIn = ds.rows || [];
  let columns = ds.columns;
  if (!columns) {
    const first = rowsIn.find((r) => r && !Array.isArray(r));
    columns = first ? Object.keys(first) : [];
  }
  const rowArrays = rowsIn.map((r) => (Array.isArray(r) ? r : columns.map((c) => r[c])));
  let typesIn = ds.types;
  if (!typesIn) {
    typesIn = columns.map((_, i) => {
      const sample = rowArrays.map((r) => r[i]).find((x) => x !== null && x !== undefined);
      return sample === undefined ? 12 : inferDatatype(sample, `${what}.columns[${i}]`);
    });
  }
  const types = typesIn.map((t) => resolveDatatype(t));
  if (types.length !== columns.length) throw codecError('E_ENCODE', `${what}: DataSet types/columns length mismatch`);
  return {
    numOfColumns: Long.fromNumber(columns.length, true),
    columns: columns.map(String),
    types,
    rows: rowArrays.map((r, ri) => ({
      elements: types.map((t, ci) => {
        const el = {};
        const v = r[ci];
        if (v !== null && v !== undefined) encodeValue(el, t, v, `${what}.rows[${ri}][${ci}]`, 'scalar');
        return el;
      }),
    })),
  };
}

function encodeTemplate(t, what) {
  if (!t || typeof t !== 'object') throw codecError('E_ENCODE', `${what}: Template must be an object`);
  const out = {};
  if (t.version != null) out.version = String(t.version);
  if (t.template_ref != null) out.templateRef = String(t.template_ref);
  if (t.is_definition != null) out.isDefinition = !!t.is_definition;
  out.metrics = (t.metrics || []).map((m, i) => encodeMetric(m, `${what}.metrics[${i}]`));
  out.parameters = (t.parameters || []).map((p, i) => {
    const w = `${what}.parameters[${i}]`;
    const param = {};
    if (p.name != null) param.name = String(p.name);
    let type = resolveDatatype(p.type);
    if (type === null && p.value != null) type = inferDatatype(p.value, w);
    if (type !== null) param.type = type;
    if (p.value != null) encodeValue(param, type, p.value, w, 'scalar');
    return param;
  });
  return out;
}

function encodeMetric(m, what) {
  if (!m || typeof m !== 'object') throw codecError('E_ENCODE', `${what}: metric must be an object`);
  const out = {};
  if (m.name != null) out.name = String(m.name);
  if (m.alias != null) out.alias = jsToLong(m.alias, false, `${what}.alias`);
  if (m.timestamp != null) out.timestamp = jsToLong(toMs(m.timestamp, `${what}.timestamp`), false, `${what}.timestamp`);
  let dt = resolveDatatype(m.datatype);
  const v = m.value;
  const isNull = m.is_null === true || v === null || v === undefined;
  if (dt === null && !isNull) dt = inferDatatype(v, `${what}.value`);
  if (dt !== null) out.datatype = dt;
  if (m.is_historical) out.isHistorical = true;
  if (m.is_transient) out.isTransient = true;
  if (isNull) out.isNull = true;
  if (m.metadata && typeof m.metadata === 'object') {
    const md = {};
    for (const [pb, key] of METADATA_FIELDS) {
      const x = m.metadata[key] ?? m.metadata[pb];
      if (x == null) continue;
      if (pb === 'size' || pb === 'seq') md[pb] = jsToLong(x, false, `${what}.metadata.${key}`);
      else if (pb === 'isMultiPart') md[pb] = !!x;
      else md[pb] = String(x);
    }
    out.metadata = md;
  }
  if (m.properties && typeof m.properties === 'object' && Object.keys(m.properties).length) {
    out.properties = encodePropertySet(m.properties, `${what}.properties`);
  }
  if (!isNull) encodeValue(out, dt, v, `${what}.value`, 'metric');
  return out;
}

function encodePayloadObject(tree) {
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) {
    throw codecError('E_ENCODE', 'sparkplug_b: payload must be an object');
  }
  const out = {};
  if (tree.timestamp != null) out.timestamp = jsToLong(toMs(tree.timestamp, 'timestamp'), false, 'timestamp');
  if (tree.seq != null) out.seq = jsToLong(tree.seq, false, 'seq');
  if (tree.uuid != null) out.uuid = String(tree.uuid);
  if (tree.body != null) out.body = toBytes(tree.body, 'body');
  const metrics = tree.metrics == null ? [] : tree.metrics;
  if (!Array.isArray(metrics)) throw codecError('E_ENCODE', 'sparkplug_b: metrics must be an array');
  out.metrics = metrics.map((m, i) => encodeMetric(m, `metrics[${i}]`));
  return out;
}

// ---------------------------------------------------------------- protojson

function snakeToCamel(s) {
  return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function normalizeKeys(v) {
  if (Array.isArray(v)) return v.map(normalizeKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[snakeToCamel(k)] = normalizeKeys(x);
    return out;
  }
  return v;
}

// ---------------------------------------------------------------- codec

const STATE_RE = /^spBv1\.0\/STATE(\/|$)/;

function create(opts = {}) {
  const compression = opts.compression || 'none';
  const format = opts.format || 'protobuf';
  if (!['none', 'gzip', 'auto'].includes(compression)) {
    throw codecError('E_CODEC', `sparkplug_b: unknown compression '${compression}'`);
  }
  if (!['protobuf', 'json'].includes(format)) throw codecError('E_CODEC', `sparkplug_b: unknown format '${format}'`);
  const { Payload } = types();

  function parseBytes(b) {
    if (format === 'json') {
      let obj;
      try {
        obj = JSON.parse(b.toString('utf8'));
      } catch (e) {
        throw codecError('E_DECODE', `sparkplug_b(json): invalid JSON: ${e.message}`);
      }
      try {
        return Payload.fromObject(normalizeKeys(obj));
      } catch (e) {
        throw codecError('E_DECODE', `sparkplug_b(json): ${e.message}`);
      }
    }
    try {
      return Payload.decode(b);
    } catch (e) {
      throw codecError('E_DECODE', `sparkplug_b: invalid protobuf: ${e.message}`);
    }
  }

  function gunzip(b) {
    try {
      return zlib.gunzipSync(b);
    } catch (e) {
      throw codecError('E_DECODE', `sparkplug_b: gunzip failed: ${e.message}`);
    }
  }

  return {
    type: 'sparkplug_b',
    contentType: format === 'json' ? 'application/json' : 'application/x-protobuf',
    decode(buf, ctx = {}) {
      let b = toBuffer(buf);
      if (ctx.topic && STATE_RE.test(ctx.topic)) {
        const text = b.toString('utf8');
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
      if (compression === 'gzip') {
        if (!isGzip(b)) throw codecError('E_DECODE', 'sparkplug_b: expected gzip-compressed payload');
        b = gunzip(b);
      } else if (compression === 'auto' && isGzip(b)) {
        b = gunzip(b);
      }
      let msg = parseBytes(b);
      if (compression !== 'none' && msg.uuid === 'SPBV1.0_COMPRESSED' && msg.body && msg.body.length) {
        const alg = (msg.metrics || []).find((m) => m.name === 'algorithm');
        const name = alg && alg.stringValue ? alg.stringValue.toUpperCase() : 'DEFLATE';
        let inner;
        try {
          inner = name === 'GZIP' ? zlib.gunzipSync(msg.body) : zlib.inflateSync(msg.body);
        } catch (e) {
          throw codecError('E_DECODE', `sparkplug_b: ${name} body decompression failed: ${e.message}`);
        }
        msg = parseBytes(Buffer.from(inner));
      }
      try {
        return decodePayloadMessage(msg);
      } catch (e) {
        if (e.code) throw e;
        throw codecError('E_DECODE', `sparkplug_b: ${e.message}`);
      }
    },
    encode(tree, ctx = {}) {
      if (ctx.topic && STATE_RE.test(ctx.topic)) {
        return Buffer.from(typeof tree === 'string' ? tree : JSON.stringify(tree), 'utf8');
      }
      let bytes;
      try {
        const msg = Payload.fromObject(encodePayloadObject(tree));
        if (format === 'json') {
          const obj = Payload.toObject(msg, { longs: String, bytes: String, json: true });
          bytes = Buffer.from(JSON.stringify(obj), 'utf8');
        } else {
          bytes = Buffer.from(Payload.encode(msg).finish());
        }
      } catch (e) {
        if (e.code) throw e;
        throw codecError('E_ENCODE', `sparkplug_b: ${e.message}`);
      }
      return compression === 'gzip' ? zlib.gzipSync(bytes) : bytes;
    },
  };
}

module.exports = {
  create,
  DATATYPES,
  DATATYPE_NAMES,
  resolveDatatype,
  inferDatatype,
  shortestFloat32,
  /** @internal for tests and tooling */
  _types: types,
};
