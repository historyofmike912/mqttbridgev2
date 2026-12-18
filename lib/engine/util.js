'use strict';
/**
 * Small helpers shared by the engine modules. No NF or MQTT dependencies.
 */
const crypto = require('crypto');

/** @param {any} v */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
}

/**
 * Parse a duration (format §2): "500ms", "30s", "5m", "1h", "2d", or a number of seconds.
 * @param {string|number|null|undefined} v
 * @returns {number|undefined} milliseconds
 */
function parseDuration(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return v * 1000;
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/.exec(String(v));
  if (!m) {
    const err = new Error(`invalid duration: ${v}`);
    /** @type {any} */ (err).code = 'E_DURATION';
    throw err;
  }
  const n = Number(m[1]);
  switch (m[2] || 's') {
    case 'ms': return n;
    case 's': return n * 1000;
    case 'm': return n * 60000;
    case 'h': return n * 3600000;
    case 'd': return n * 86400000;
  }
  return undefined;
}

/**
 * Apply parameter defaults and coerce types (format §2). Durations become ms.
 * @param {any[]} parameters  definition.parameters
 * @param {Record<string, any>} values  integration.params
 * @param {string} role
 * @returns {{params: Record<string, any>, errors: string[]}}
 */
function applyParams(parameters, values, role) {
  /** @type {Record<string, any>} */
  const params = {};
  const errors = [];
  const given = values || {};
  for (const p of parameters || []) {
    if (!p || !p.name) continue;
    if (Array.isArray(p.roles) && p.roles.length && role && !p.roles.includes(role)) {
      if (given[p.name] === undefined) continue;
    }
    let v = given[p.name] !== undefined ? given[p.name] : p.default;
    if (v === undefined || v === null || v === '') {
      if (p.required && (!p.roles || !role || p.roles.includes(role))) errors.push(`parameter ${p.name} is required`);
      if (v !== undefined) params[p.name] = v;
      continue;
    }
    try {
      switch (p.type) {
        case 'integer':
          v = Number(v);
          if (!Number.isInteger(v)) throw new Error('not an integer');
          break;
        case 'number':
          v = Number(v);
          if (!Number.isFinite(v)) throw new Error('not a number');
          break;
        case 'boolean':
          v = v === true || v === 'true' || v === 1 || v === '1';
          break;
        case 'duration':
          v = parseDuration(v);
          break;
        case 'string[]':
          if (typeof v === 'string') v = v.split(',').map((s) => s.trim()).filter(Boolean);
          break;
        case 'json':
          if (typeof v === 'string') v = JSON.parse(v);
          break;
        case 'enum':
          if (Array.isArray(p.enum) && !p.enum.includes(v)) throw new Error(`must be one of ${p.enum.join(', ')}`);
          break;
        default:
          if (typeof v !== 'string') v = String(v);
      }
      if ((p.type === 'integer' || p.type === 'number')) {
        if (p.minimum !== undefined && v < p.minimum) throw new Error(`must be >= ${p.minimum}`);
        if (p.maximum !== undefined && v > p.maximum) throw new Error(`must be <= ${p.maximum}`);
      }
      if (p.pattern && typeof v === 'string' && !new RegExp(p.pattern).test(v)) {
        throw new Error(`does not match ${p.pattern}`);
      }
    } catch (e) {
      errors.push(`parameter ${p.name}: ${/** @type {Error} */ (e).message}`);
    }
    params[p.name] = v;
  }
  // Undeclared params pass through untouched, so ad-hoc templates can use them.
  for (const [k, v] of Object.entries(given)) if (!(k in params)) params[k] = v;
  return { params, errors };
}

/**
 * Deterministic JSON (sorted keys), used for hashing and dedupe.
 * @param {any} v
 * @returns {string}
 */
function stableStringify(v) {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Buffer.isBuffer(v)) return JSON.stringify(v.toString('base64'));
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

/** @param {any} v */
function hashOf(v) {
  return crypto.createHash('sha1').update(stableStringify(v)).digest('hex');
}

/**
 * Timestamp in ms from ms, seconds, ISO string or Date. Returns undefined when unparseable.
 * @param {any} v
 */
function toMs(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return Number.isFinite(v) ? (v < 1e11 ? v * 1000 : v) : undefined;
  if (typeof v === 'string') {
    if (/^-?\d+(\.\d+)?$/.test(v)) return toMs(Number(v));
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/**
 * Stringify an attribute value for NF (attrs are map<string,string>).
 * @param {any} v
 * @returns {string|undefined}
 */
function attrString(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** @param {Error & {code?: string}} e @param {string} [fallback] */
function errMessage(e, fallback) {
  if (!e) return fallback || 'unknown error';
  return e.message || String(e);
}

/**
 * Create an Error with a code.
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [extra]
 */
function codedError(code, message, extra) {
  const e = /** @type {Error & {code: string}} */ (new Error(message));
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

/** A no-op logger. */
const nullLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return nullLog; } };

/**
 * Prefix-binding child logger over the injected `{debug,info,warn,error}` log.
 * @param {any} log
 * @param {Record<string, any>} fields
 */
function childLog(log, fields) {
  if (!log) return nullLog;
  if (typeof log.child === 'function') {
    try { return log.child(fields); } catch { /* fall through */ }
  }
  const wrap = (lvl) => (msg, f) => log[lvl] && log[lvl](msg, Object.assign({}, fields, f || {}));
  return { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error'), child: (f) => childLog(log, Object.assign({}, fields, f)) };
}

/** Default clock (used when lib/clock.js is absent). */
const systemClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
};

/**
 * Value equality for dedupe / COV (primitives, arrays, objects).
 * @param {any} a @param {any} b
 */
function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') return stableStringify(a) === stableStringify(b);
  return false;
}

/**
 * Promise with a timeout.
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @param {string} what
 * @returns {Promise<T>}
 */
function withTimeout(p, ms, what) {
  let t;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(codedError('E_TIMEOUT', `${what} timed out after ${ms}ms`)), ms); }),
  ]);
}

module.exports = {
  isPlainObject,
  parseDuration,
  applyParams,
  stableStringify,
  hashOf,
  toMs,
  attrString,
  errMessage,
  codedError,
  nullLog,
  childLog,
  systemClock,
  sameValue,
  withTimeout,
};
