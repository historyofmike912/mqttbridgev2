'use strict';

/**
 * The built-in function library (§5.4). Every function is registered as a
 * JSONata function `$name(...)`. Functions are plain JS: missing arguments
 * arrive as `undefined`, and most functions return `undefined` for an
 * `undefined` input so the surrounding key is omitted.
 */

const crypto = require('crypto');
const units = require('./units');

// ------------------------------------------------------------------ time

const FIXED_OFFSET = /^([+-])(\d{2}):?(\d{2})?$/;
const dtfCache = new Map();

function zoneFormatter(zone) {
  let f = dtfCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    dtfCache.set(zone, f);
  }
  return f;
}

/**
 * Offset of `zone` from UTC at instant `ms`, in minutes (east positive).
 * @param {number} ms
 * @param {string} zone 'Z' | 'UTC' | '+01:00' | 'local' | IANA name
 */
function zoneOffsetMinutes(ms, zone) {
  if (zone == null || zone === 'Z' || zone === 'z') return 0;
  const fixed = FIXED_OFFSET.exec(zone);
  if (fixed) {
    const sign = fixed[1] === '-' ? -1 : 1;
    const h = Number(fixed[2]);
    const m = Number(fixed[3] || 0);
    if (h > 23 || m > 59) throw new Error(`$ts: bad offset "${zone}"`);
    return sign * (h * 60 + m);
  }
  if (zone === 'local') return -new Date(ms).getTimezoneOffset();
  let f;
  try {
    f = zoneFormatter(zone);
  } catch (e) {
    throw new Error(`$ts: unknown time zone "${zone}"`);
  }
  const whole = Math.floor(ms / 1000) * 1000;
  const parts = {};
  for (const p of f.formatToParts(new Date(whole))) parts[p.type] = p.value;
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - whole) / 60000);
}

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * $ts(ms, opts?) → ISO-8601. opts {zone, digits}. Fractional digits are
 * truncated (never rounded up into the future).
 */
function ts(input, opts) {
  const ms = parseTime(input);
  if (ms === undefined) return undefined;
  const o = typeof opts === 'string' ? { zone: opts } : (opts || {});
  const zone = o.zone == null ? 'Z' : String(o.zone);
  const digits = o.digits == null ? 3 : Number(o.digits);
  if (!Number.isInteger(digits) || digits < 0 || digits > 6) throw new Error('$ts: digits must be an integer 0..6');

  const micros = Math.round(ms * 1000);
  const wholeMs = Math.floor(micros / 1000);
  const offset = zoneOffsetMinutes(wholeMs, zone);
  const secondsMicros = ((micros % 1e6) + 1e6) % 1e6;
  const d = new Date(Math.floor(micros / 1e6) * 1000 + offset * 60000);
  const year = d.getUTCFullYear();
  const y = year >= 0 && year <= 9999 ? String(year).padStart(4, '0') : (year < 0 ? '-' : '+') + String(Math.abs(year)).padStart(6, '0');
  let out = `${y}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  if (digits > 0) out += '.' + String(secondsMicros).padStart(6, '0').slice(0, digits);
  if (zone === 'Z' || zone === 'z') return out + 'Z';
  const sign = offset < 0 ? '-' : '+';
  const a = Math.abs(offset);
  return `${out}${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

/** $epoch(ms, unit?) — unit 's' (integer seconds, floored) or 'ms' (default). */
function epoch(input, unit) {
  const ms = parseTime(input);
  if (ms === undefined) return undefined;
  const u = unit == null ? 'ms' : String(unit);
  if (u === 'ms') return ms;
  if (u === 's') return Math.floor(ms / 1000);
  throw new Error(`$epoch: unit must be "s" or "ms", got "${u}"`);
}

// Below 1e11 an epoch number is taken as seconds (1e11 s is year 5138; 1e11 ms is 1973).
const SECONDS_THRESHOLD = 1e11;
const ISO_FRACTION = /\.(\d+)/;

/** $parseTime(any) → epoch ms. ISO strings, Dates, epoch seconds or ms. */
function parseTime(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.getTime();
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return undefined;
    return Math.abs(v) < SECONDS_THRESHOLD ? v * 1000 : v;
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^[+-]?\d+(\.\d+)?$/.test(s)) return parseTime(Number(s));
    const base = Date.parse(s);
    if (Number.isNaN(base)) return undefined;
    // Keep sub-millisecond precision that Date.parse drops.
    const m = ISO_FRACTION.exec(s);
    if (m && m[1].length > 3) {
      const extra = Number('0.' + m[1].slice(3).padEnd(3, '0').slice(0, 3));
      return base + extra;
    }
    return base;
  }
  return undefined;
}

// ------------------------------------------------------------------ strings

/** $pad(n, width, char?) — left-pad to width with char (default "0"). */
function pad(n, width, ch) {
  if (n === undefined || n === null) return undefined;
  const c = ch == null || ch === '' ? '0' : String(ch);
  return String(n).padStart(Number(width) || 0, c);
}

/** $sanitize(s, chars, repl?) — replace any char in `chars` with repl (default "_"). */
function sanitize(s, chars, repl) {
  if (s === undefined || s === null) return undefined;
  const set = new Set(Array.from(String(chars == null ? '' : chars)));
  const r = repl == null ? '_' : String(repl);
  return Array.from(String(s)).map((c) => (set.has(c) ? r : c)).join('');
}

/** Split into words at non-alphanumerics and camelCase boundaries. */
function words(s) {
  return String(s)
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/** $slug(s) — "AHU-1 Supply Air" → "ahu-1-supply-air". */
function slug(s) {
  if (s === undefined || s === null) return undefined;
  return String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** $snake(s) — "Supply Air Temp" / "supplyAirTemp" → "supply_air_temp". */
function snake(s) {
  if (s === undefined || s === null) return undefined;
  return words(s).map((w) => w.toLowerCase()).join('_');
}

/** $camel(s) — "supply air temp" → "supplyAirTemp". */
function camel(s) {
  if (s === undefined || s === null) return undefined;
  return words(s).map((w, i) => {
    const l = w.toLowerCase();
    return i === 0 ? l : l[0].toUpperCase() + l.slice(1);
  }).join('');
}

function lower(s) { return s === undefined || s === null ? undefined : String(s).toLowerCase(); }
function upper(s) { return s === undefined || s === null ? undefined : String(s).toUpperCase(); }

// ------------------------------------------------------------------ uuids

function uuidBytes(ns) {
  const hex = String(ns).replace(/^urn:uuid:/i, '').replace(/[{}-]/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error(`invalid namespace UUID "${ns}"`);
  return Buffer.from(hex, 'hex');
}

function nameUuid(algorithm, version, ns, name) {
  if (name === undefined || name === null) return undefined;
  const h = crypto.createHash(algorithm);
  h.update(uuidBytes(ns));
  h.update(Buffer.isBuffer(name) ? name : Buffer.from(String(name), 'utf8'));
  const b = h.digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | (version << 4);
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** $uuid5(namespace, name) — RFC 4122 v5 (SHA-1); Go uuid.NewSHA1. */
const uuid5 = (ns, name) => nameUuid('sha1', 5, ns, name);
/** $md5uuid(namespace, name) — RFC 4122 v3 (MD5); Go uuid.NewMD5, as NF services use. */
const md5uuid = (ns, name) => nameUuid('md5', 3, ns, name);

// ------------------------------------------------------------------ values

const FALSY_STRINGS = new Set(['', '0', 'false', 'off', 'no', 'inactive', 'f', 'n']);

function truthy(v) {
  if (typeof v === 'string') return !FALSY_STRINGS.has(v.trim().toLowerCase());
  if (Array.isArray(v)) return v.length > 0;
  return Boolean(v);
}

/** $bool01(v, polarity?) → 1/0; undefined/null → undefined. */
function bool01(v, polarity) {
  if (v === undefined || v === null) return undefined;
  const p = polarity == null ? 'normal' : String(polarity).toLowerCase();
  if (p !== 'normal' && p !== 'inverted') throw new Error(`$bool01: polarity must be "normal" or "inverted", got "${polarity}"`);
  const t = truthy(v);
  return (p === 'inverted' ? !t : t) ? 1 : 0;
}

/** $num(v, default?) — coerce to a finite number, else `default`. */
function num(v, dflt) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : dflt;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '') return dflt;
    const n = Number(s);
    return Number.isFinite(n) ? n : dflt;
  }
  return dflt;
}

/** $round(n, digits) — half away from zero, decimal-exact for typical inputs. */
function round(n, digits) {
  if (n === undefined || n === null) return undefined;
  const x = Number(n);
  if (!Number.isFinite(x)) return undefined;
  const d = digits == null ? 0 : Math.trunc(Number(digits));
  const sign = x < 0 ? -1 : 1;
  const r = Number(Math.round(Number(`${Math.abs(x)}e${d}`)) + `e${-d}`);
  return Number.isNaN(r) ? sign * Math.round(Math.abs(x) * 10 ** d) / 10 ** d : sign * r || 0;
}

/**
 * $tidy(v, decimals?) — a number without binary float noise. With decimals ≥ 0 it is rounded
 * like $round. Otherwise a value that is exactly a 32-bit float (BACnet REAL, what NF stores for
 * most analog points) becomes the shortest decimal that is the same float32: 73.27999877929688
 * gives 73.28. Doubles that are not float32 values, integers and non-numbers pass through.
 */
function tidy(v, decimals) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v;
  const d = decimals === undefined || decimals === null || decimals === '' ? -1 : Number(decimals);
  if (Number.isFinite(d) && d >= 0) return round(v, d);
  if (Number.isInteger(v) || Math.fround(v) !== v) return v;
  for (let p = 1; p <= 9; p++) {
    const n = Number(v.toPrecision(p));
    if (Math.fround(n) === v) return n;
  }
  return v;
}

/** $coalesce(a, b, …) — first argument not undefined, null, "" or []. */
function coalesce(...args) {
  for (const a of args) {
    if (a === undefined || a === null || a === '') continue;
    if (Array.isArray(a) && a.length === 0) continue;
    return a;
  }
  return undefined;
}

// ------------------------------------------------------------------ points

/**
 * $attr(point, name). Looks up, in order:
 *  1. attrs[name] (covers prefixed keys such as "model.equipRef");
 *  2. for "layer.key" where layer is the point's own layer, attrs[key];
 *  3. for an unprefixed name, the first "<layer>.name" key in attrs;
 *  4. a top-level primitive field of the point (name, class, units, …).
 */
function attr(point, name) {
  if (!point || typeof point !== 'object' || name == null) return undefined;
  const key = String(name);
  const attrs = point.attrs && typeof point.attrs === 'object' ? point.attrs : {};
  if (Object.prototype.hasOwnProperty.call(attrs, key)) return attrs[key];
  const dot = key.indexOf('.');
  if (dot > 0) {
    const layer = key.slice(0, dot);
    const rest = key.slice(dot + 1);
    if (layer === point.layer && Object.prototype.hasOwnProperty.call(attrs, rest)) return attrs[rest];
    const nested = point.layers && point.layers[layer];
    if (nested && typeof nested === 'object' && Object.prototype.hasOwnProperty.call(nested, rest)) return nested[rest];
    return undefined;
  }
  for (const k of Object.keys(attrs)) {
    const i = k.indexOf('.');
    if (i > 0 && k.slice(i + 1) === key) return attrs[k];
  }
  const top = point[key];
  if (top !== null && typeof top === 'object') return undefined;
  return top;
}

function enumLabels(point) {
  if (!point || typeof point !== 'object') return null;
  const e = point.enum !== undefined ? point.enum : point.enumeration;
  if (Array.isArray(e) || (e && typeof e === 'object')) return e;
  return null;
}

/** $enumIndex(point, label) — label → index (array position, or object key as a number). */
function enumIndex(point, label) {
  const e = enumLabels(point);
  if (!e || label === undefined || label === null) return undefined;
  const l = String(label);
  if (Array.isArray(e)) {
    let i = e.indexOf(l);
    if (i < 0) i = e.findIndex((x) => String(x).toLowerCase() === l.toLowerCase());
    return i < 0 ? undefined : i;
  }
  for (const [k, v] of Object.entries(e)) if (String(v) === l) return Number.isNaN(Number(k)) ? k : Number(k);
  return undefined;
}

/** $enumLabel(point, index) — index → label. */
function enumLabel(point, index) {
  const e = enumLabels(point);
  if (!e || index === undefined || index === null) return undefined;
  const v = Array.isArray(e) ? e[Number(index)] : e[String(index)];
  return v === undefined ? undefined : v;
}

// ------------------------------------------------------------------ units

function unitsFn(nfUnits, vocabulary) { return units.toVocab(nfUnits, vocabulary); }
function unitsFromFn(s, vocabulary) { return units.fromVocab(s, vocabulary == null ? undefined : vocabulary); }

/** The built-in library, keyed by JSONata name (without `$`). */
// ------------------------------------------------------------------ device info, relative paths

/** Values that mean "not reported": a device that leaves a property empty or says N/A. */
const NOT_REPORTED = /^(n\/?a|none|null|unknown|not[ _-]?applicable|-)$/i;

/** Short names for BACnet Device object properties (NF stores them as `device_prop_<name>`). */
const DEVICE_FIELDS = {
  make: ['vendor_name'],
  vendor: ['vendor_name'],
  model: ['model_name'],
  firmware: ['firmware_revision', 'application_software_version'],
  software: ['application_software_version', 'firmware_revision'],
  serial: ['serial_number'],
  name: ['object_name'],
  location: ['location'],
  description: ['description'],
};

/**
 * $deviceInfo(points, field) — a property of the device the points belong to, read from the
 * points' own attributes: the BACnet driver copies the Device object's properties onto every
 * point as `device_prop_*` (vendor_name, model_name, firmware_revision, …). Checks each point
 * (any layer, `$attr` rules) and returns the first value that is reported; empty, "N/A",
 * "unknown" and similar count as not reported. `field` is a short name (make, vendor, model,
 * firmware, software, serial, name, location, description), a `device_prop_` property name
 * without the prefix, or a full attribute name.
 * @param {any} points a PointView or an array of them @param {string} field
 */
function deviceInfo(points, field) {
  if (points === undefined || points === null || field === undefined || field === null) return undefined;
  const list = Array.isArray(points) ? points : [points];
  const f = String(field);
  const names = (DEVICE_FIELDS[f] || [f]).flatMap((n) => (n.startsWith('device_prop_') ? [n] : [`device_prop_${n}`, n]));
  for (const name of names) {
    for (const p of list) {
      const v = attr(p, name);
      if (v === undefined || v === null || typeof v === 'object') continue;
      const s = String(v).trim();
      if (s === '' || NOT_REPORTED.test(s)) continue;
      return s;
    }
  }
  return undefined;
}

/** Niagara ORD path names escape characters as $xx (hex): "Zone$201" → "Zone 1". */
function unescapeOrdName(s) {
  return String(s).replace(/\$([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/**
 * The names above a point, nearest first.
 * - Niagara (Fox) points carry their component path (`path`, e.g.
 *   /Drivers/BacnetNetwork/AHU1/points/SAT): the ancestors are its folders, so the parent of
 *   SAT is "points" and its grandparent "AHU1", as in a Niagara slot path.
 * - Other points: their equipment (model `equipRef`, else the NF parent name, else the
 *   BACnet device object's name), then the site (model `siteRef`).
 * @param {any} p
 * @returns {string[]}
 */
function ancestors(p) {
  const path = attr(p, 'path');
  if (typeof path === 'string' && path.startsWith('/')) {
    const parts = path.split('/').filter(Boolean).map(unescapeOrdName);
    return parts.slice(0, -1).reverse();
  }
  const str = (v) => (v === undefined || v === null || typeof v === 'object' || String(v) === '' ? undefined : String(v));
  const equip = str(attr(p, 'model.equipRef')) || str(attr(p, 'equipRef')) || str(p && p.parentName) || str(attr(p, 'device_prop_object_name'));
  const site = str(attr(p, 'model.siteRef')) || str(attr(p, 'siteRef'));
  const out = [];
  if (equip) out.push(equip);
  if (site) out.push(site);
  return out;
}

/**
 * $relPath(p, spec) — a name relative to a point, in the style of a Niagara relative path:
 *   "displayName"                   the point's own name
 *   "~parent/displayName"           its parent's name (the equipment or device)
 *   "~parent/~parent/displayName"   one level further up, and so on
 *   "tag:<name>"                    a point attribute or semantic tag (any layer), e.g. tag:floorRef
 * `name` may be used instead of `displayName`. Returns undefined when the level does not exist,
 * so `$coalesce(…)` can fall back to a parameter or the asset table.
 * @param {any} p @param {string} spec
 */
function relPath(p, spec) {
  if (!p || typeof p !== 'object' || spec === undefined || spec === null) return undefined;
  const s = String(spec).trim();
  if (s.startsWith('tag:')) {
    const v = attr(p, s.slice(4).trim());
    return v === undefined || v === null || typeof v === 'object' || String(v) === '' ? undefined : String(v);
  }
  const steps = s.split('/').map((x) => x.trim()).filter(Boolean);
  const last = steps.pop();
  if (last !== 'displayName' && last !== 'name') throw new Error(`$relPath: "${s}" must end in displayName (or name), or be tag:<attribute>`);
  if (steps.some((x) => x !== '~parent')) throw new Error(`$relPath: "${s}": only ~parent/ steps can come before displayName`);
  if (!steps.length) {
    const path = attr(p, 'path');
    if (typeof path === 'string' && path.startsWith('/')) {
      const parts = path.split('/').filter(Boolean);
      if (parts.length) return unescapeOrdName(parts[parts.length - 1]);
    }
    return p.name === undefined || p.name === null ? undefined : String(p.name);
  }
  return ancestors(p)[steps.length - 1];
}

const builtins = {
  ts,
  epoch,
  parseTime,
  pad,
  sanitize,
  slug,
  snake,
  camel,
  lower,
  upper,
  uuid5,
  md5uuid,
  bool01,
  num,
  round,
  tidy,
  units: unitsFn,
  unitsFrom: unitsFromFn,
  attr,
  coalesce,
  enumIndex,
  enumLabel,
  deviceInfo,
  relPath,
};
// $trim is JSONata's own built-in and is left in place.

module.exports = { builtins, zoneOffsetMinutes, truthy, words };
