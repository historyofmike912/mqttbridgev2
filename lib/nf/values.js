'use strict';
/**
 * Conversions between NF REST JSON (protojson, camelCase) and the plain JS
 * shapes the rest of the app uses: hpl Value oneof <-> JS value, protobuf
 * Timestamp/Duration <-> ms, and NF Point JSON -> PointView (format §7.2).
 */

const VALUE_KEYS = ['null', 'boolean', 'unsigned', 'signed', 'real', 'double', 'octetString', 'characterString'];
const SNAKE = { octet_string: 'octetString', character_string: 'characterString' };

/**
 * Parse a duration: number = seconds, "500ms" | "30s" | "5m" | "1h" | "2d",
 * protobuf JSON "1.5s", ISO-8601 "PT5M". Returns ms, or null for none/empty.
 * @param {string|number|null|undefined} d
 * @returns {number|null}
 */
function parseDuration(d) {
  if (d === null || d === undefined || d === '' || d === 'none' || d === false) return null;
  if (typeof d === 'number') return Number.isFinite(d) ? d * 1000 : null;
  const s = String(d).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const iso = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(s);
  if (iso && s.length > 1 && s.toUpperCase() !== 'PT') {
    const [, dd, hh, mm, ss] = iso;
    return ((+dd || 0) * 86400 + (+hh || 0) * 3600 + (+mm || 0) * 60 + (+ss || 0)) * 1000;
  }
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
  let total = 0, matched = '', m;
  while ((m = re.exec(s))) {
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    total += n * (u === 'ms' ? 1 : u === 's' ? 1000 : u === 'm' ? 60000 : u === 'h' ? 3600000 : 86400000);
    matched += m[0];
  }
  if (!matched || matched.replace(/\s/g, '') !== s.replace(/\s/g, '')) {
    const err = new Error(`invalid duration: ${JSON.stringify(d)}`);
    err.code = 'E_DURATION';
    throw err;
  }
  return total;
}

/** ms -> protobuf JSON Duration string ("1.5s"). */
function msToDuration(ms) {
  const s = Math.max(0, ms) / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(3).replace(/0+$/, '')}s`;
}

/** Any time (ms number, seconds number, ISO string, Date, {seconds,nanos}) -> ms, or null. */
function toMs(t) {
  if (t === null || t === undefined || t === '') return null;
  if (t instanceof Date) return t.getTime();
  if (typeof t === 'number') return t < 1e11 ? t * 1000 : t; // seconds vs ms heuristic
  if (typeof t === 'object' && t.seconds !== undefined) return Number(t.seconds) * 1000 + Math.floor((t.nanos || 0) / 1e6);
  if (typeof t === 'string') {
    if (/^\d+(\.\d+)?$/.test(t)) return toMs(Number(t));
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/** Internal time (numbers are already epoch ms) -> ms, or null. */
function msOf(t) {
  if (typeof t === 'number') return Number.isFinite(t) ? t : null;
  return toMs(t);
}

/** ms -> RFC3339 string for protobuf Timestamp JSON. */
function msToIso(ms) {
  return new Date(ms).toISOString();
}

/**
 * hpl Value JSON -> typed JS value. Accepts camelCase or snake_case keys, and
 * the WriteValue wrapper ({normalized: Value}) / Any ({"@type", ...}).
 * @returns {{value: any, ts: number|null, has: boolean}}
 */
function fromHplValue(v) {
  if (!v || typeof v !== 'object') return { value: null, ts: null, has: false };
  if (v.normalized) return fromHplValue(v.normalized);
  const ts = toMs(v.ts);
  for (const raw of Object.keys(v)) {
    const k = SNAKE[raw] || raw;
    if (!VALUE_KEYS.includes(k)) continue;
    const x = v[raw];
    switch (k) {
      case 'null': if (x === false) continue; return { value: null, ts, has: true };
      case 'boolean': return { value: !!x, ts, has: true };
      case 'unsigned': case 'signed': case 'real': case 'double': {
        // protojson writes NaN/Infinity as strings, and 64-bit ints as strings.
        const n = typeof x === 'string' ? Number(x) : x;
        return { value: Number.isFinite(n) ? n : null, ts, has: true };
      }
      case 'octetString': return { value: x, ts, has: true }; // base64
      case 'characterString': return { value: String(x), ts, has: true };
      default: break;
    }
  }
  if (v.value !== undefined && typeof v.value !== 'object') {
    // already-normalized shapes (applications-sdk style {value, ts})
    return { value: v.value, ts, has: true };
  }
  return { value: null, ts, has: false };
}

/**
 * Typed JS value -> hpl Value JSON. Numbers are written as `double` (what
 * gobac src/udmi does), booleans as `boolean`, strings as `characterString`,
 * null as `{null: true}`.
 * @param {any} value
 * @param {number} [tsMs]
 * @param {string} [type] force a oneof key (real|double|signed|unsigned|boolean|characterString)
 */
function toHplValue(value, tsMs, type) {
  const out = {};
  if (tsMs !== undefined && tsMs !== null) out.ts = msToIso(tsMs);
  if (value === null || value === undefined) { out.null = true; return out; }
  if (type) {
    if (type === 'boolean') out.boolean = !!value;
    else if (type === 'characterString') out.characterString = String(value);
    else out[type] = Number(value);
    return out;
  }
  if (typeof value === 'boolean') out.boolean = value;
  else if (typeof value === 'number') {
    if (!Number.isFinite(value)) { out.null = true; return out; }
    out.double = value;
  } else if (typeof value === 'bigint') out.double = Number(value);
  else if (typeof value === 'string') out.characterString = value;
  else out.characterString = JSON.stringify(value);
  return out;
}

/** Strict-ish value equality used for dedupe and echo confirmation. */
function valuesEqual(a, b, tol = 1e-6) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  const na = typeof a === 'boolean' ? (a ? 1 : 0) : Number(a);
  const nb = typeof b === 'boolean' ? (b ? 1 : 0) : Number(b);
  if (typeof a !== 'string' && typeof b !== 'string' && Number.isFinite(na) && Number.isFinite(nb)) {
    return Math.abs(na - nb) <= tol * Math.max(1, Math.abs(na), Math.abs(nb));
  }
  if ((typeof a === 'string') !== (typeof b === 'string')) {
    // "21.5" vs 21.5
    if (Number.isFinite(na) && Number.isFinite(nb)) return Math.abs(na - nb) <= tol * Math.max(1, Math.abs(na));
  }
  return String(a) === String(b);
}

function stringifyAttrs(attrs) {
  const out = {};
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined) continue;
    out[k] = v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return out;
}

const STALE_RE = /^stale\b/i;
const BAD_FLAGS = new Set(['QUALITY_FLAG_STALE', 'QUALITY_FLAG_DEAD', 'QUALITY_FLAG_NEVER_REPORTED']);
const WRITABLE_TYPE_RE = /(analog|binary|multi[-_ ]?state)[-_ ]?(output|value)|^(ao|bo|mso|av|bv|msv)\b/i;

/**
 * Pick the primary (data-owning) layer of a split point.
 *
 * Only layers that carry attributes count. Read by id with layer '' (NF 3.10.9), a point comes
 * back as layer "default" with an entry for EVERY layer on the site, most of them empty, in a
 * different order each time (`[hpl:modbus:1 {}, llm {}, …, hpl:bacnet:1 {…}, …]`). Picking the
 * first `hpl:` entry there chose an empty protocol layer at random, so the real protocol
 * attributes were stored as `hpl:bacnet:1.device_id` and mappings that match `device_id` found
 * one point per run at best.
 * @param {any} point @param {string[]} layers @param {any[]} [split]
 */
function primaryLayerOf(point, layers, split) {
  const filled = Array.isArray(split)
    ? split.filter((s) => s && s.attrs && Object.keys(s.attrs).length).map((s) => s.layer)
    : layers;
  if (point.layer && point.layer !== 'default' && point.layer !== '' && filled.includes(point.layer)) return point.layer;
  return filled.find((l) => l.startsWith('hpl:')) || filled.find((l) => l !== 'model') || filled[0]
    || (point.layer && point.layer !== 'default' && layers.includes(point.layer) ? point.layer : '')
    || layers.find((l) => l.startsWith('hpl:')) || layers[0] || '';
}

/**
 * Build a PointView (format §7.2) from NF Point JSON (LAYERS_SPLIT or
 * LAYERS_COLLAPSED) and an optional newer Value.
 * @param {object} point NF Point JSON
 * @param {object} [opts] {value: hpl Value JSON, primaryLayer, writableAttr}
 * @returns {import('../types').PointView}
 */
function pointView(point, opts = {}) {
  const split = point.splitAttrs || point.split_attrs || [];
  const layers = split.map((s) => s.layer);
  const primary = opts.primaryLayer || primaryLayerOf(point, layers, split);
  const attrs = {};
  for (const [k, v] of Object.entries(point.attrs || {})) attrs[k] = v;
  for (const s of split) {
    for (const [k, v] of Object.entries(s.attrs || {})) {
      if (s.layer === primary) attrs[k] = v;
      else attrs[`${s.layer}.${k}`] = v;
    }
  }
  const modelAttr = (k) => (primary === 'model' ? attrs[k] : attrs[`model.${k}`] !== undefined ? attrs[`model.${k}`] : attrs[k]);

  const lv = fromHplValue(opts.value || point.latestValue || point.latest_value);
  const errObj = point.latestError || point.latest_error || null;
  const errMsg = errObj && errObj.message ? String(errObj.message) : '';
  const errTs = errObj ? toMs(errObj.ts) : null;
  const errorCurrent = !!errMsg && (lv.ts === null || errTs === null || errTs >= lv.ts);
  const flags = point.qualityFlags || point.quality_flags || [];
  const stale = (errorCurrent && STALE_RE.test(errMsg)) || flags.some((f) => BAD_FLAGS.has(f));
  const fault = errorCurrent && !STALE_RE.test(errMsg);

  const unitsRaw = point.units;
  const units = !unitsRaw || unitsRaw === 'UNITS_UNKNOWN' || unitsRaw === 0 ? null : String(unitsRaw);
  const markersRaw = modelAttr('markers');
  const enumValues = point.enum && Array.isArray(point.enum.values) && point.enum.values.length ? point.enum.values : undefined;

  const writableAttr = opts.writableAttr || 'writable';
  let writable;
  const explicit = Object.entries(attrs).find(([k]) => k === writableAttr || k.endsWith(`.${writableAttr}`));
  if (explicit) writable = /^\s*true\s*$/i.test(explicit[1]);
  else if (point.writability === 'WRITABILITY_WRITABLE' || point.writability === 1) writable = true;
  else if (point.writability === 'WRITABILITY_READ_ONLY' || point.writability === 2) writable = false;
  else writable = WRITABLE_TYPE_RE.test(String(attrs.type || attrs.object_type || attrs.object_id || ''));

  return {
    uuid: point.uuid,
    name: point.name || '',
    layer: primary,
    attrs,
    class: modelAttr('class') || null,
    markers: markersRaw ? String(markersRaw).split(',').map((s) => s.trim()).filter(Boolean) : [],
    units,
    displayUnits: point.displayUnits || point.display_units || '',
    enum: enumValues,
    value: lv.has ? lv.value : null,
    ts: lv.ts,
    quality: lv.has && !stale && !fault ? 1 : 0,
    status: { stale, fault, error: errorCurrent ? errMsg : null, errorTs: errMsg ? errTs : null },
    writable,
    parentName: point.parentName || point.parent_name || '',
    hplDriver: point.hplDriver || point.hpl_driver || '',
    device: undefined,
    externalName: undefined,
    asset: {},
    map: {},
  };
}

/** Same derivation as pointView, value/quality only. */
function latestOf(point) {
  const v = pointView(point);
  return { value: v.value, ts: v.ts, quality: v.quality, status: v.status };
}

module.exports = {
  parseDuration, msToDuration, toMs, msOf, msToIso, fromHplValue, toHplValue, valuesEqual,
  stringifyAttrs, pointView, latestOf, primaryLayerOf,
};
