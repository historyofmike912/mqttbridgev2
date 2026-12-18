'use strict';
/** Shared helpers for lib/connection. */
const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * @param {string} code
 * @param {string} message
 * @param {object} [extra]
 */
function mkErr(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

/** @param {any} v */
function isSecretRef(v) {
  return v != null && typeof v === 'object' && !Buffer.isBuffer(v) && typeof v.secretRef === 'string';
}

/**
 * Resolve a secret field: inline string/Buffer, or {secretRef}.
 * @param {any} value
 * @param {{get(ref: string): Promise<string|Buffer>}|undefined} secrets
 * @param {string} field  profile path, for error messages
 * @returns {Promise<string|Buffer|undefined>}
 */
async function getSecret(value, secrets, field) {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string' || Buffer.isBuffer(value)) return value;
  if (isSecretRef(value)) {
    if (!secrets || typeof secrets.get !== 'function') {
      throw mkErr('E_SECRET', `${field}: secret '${value.secretRef}' cannot be resolved (no secret store)`, { field });
    }
    let v;
    try {
      v = await secrets.get(value.secretRef);
    } catch (e) {
      throw mkErr('E_SECRET', `${field}: secret '${value.secretRef}' is missing or unreadable: ${e.message}`, { field, cause: e });
    }
    if (v == null) throw mkErr('E_SECRET', `${field}: secret '${value.secretRef}' is missing`, { field });
    return v;
  }
  throw mkErr('E_CONFIG', `${field}: expected a string or {"secretRef": "…"}`, { field });
}

/** Like getSecret but always returns a trimmed string (or undefined). */
async function getSecretString(value, secrets, field) {
  const v = await getSecret(value, secrets, field);
  if (v == null) return undefined;
  return (Buffer.isBuffer(v) ? v.toString('utf8') : v).trim();
}

/**
 * A secret store backed by one file per secret under `dir` (local/secrets/).
 * @param {string} dir
 * @returns {{get(ref: string): Promise<Buffer>}}
 */
function createFileSecrets(dir) {
  const root = path.resolve(dir);
  return {
    async get(ref) {
      const p = path.resolve(root, String(ref));
      if (p !== root && !p.startsWith(root + path.sep)) throw mkErr('E_SECRET', `secretRef '${ref}' escapes the secrets directory`);
      return fs.readFile(p);
    },
  };
}

/** A secret store from a plain object (tests, previews). */
function createMemorySecrets(map) {
  return {
    async get(ref) {
      if (!(ref in map)) throw mkErr('E_SECRET', `no secret '${ref}'`);
      return map[ref];
    },
  };
}

/**
 * Replace `{{ a.b }}` placeholders with values from `vars`. Only plain dotted
 * paths are supported (full expressions are the template module's job).
 * Unknown paths are left untouched so callers can detect them.
 * @param {string} s
 * @param {object} vars
 */
function interpolate(s, vars) {
  if (typeof s !== 'string' || !s.includes('{{')) return s;
  return s.replace(/\{\{\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\}\}/g, (m, p) => {
    let cur = vars;
    for (const k of p.split('.')) {
      if (cur == null || typeof cur !== 'object' || !(k in cur)) return m;
      cur = cur[k];
    }
    return cur == null ? m : String(cur);
  });
}

/**
 * MQTT topic filter match (supports + and #, and $share/<g>/ prefixes).
 * @param {string} filter
 * @param {string} topic
 */
function topicMatches(filter, topic) {
  let f = filter;
  if (f.startsWith('$share/')) f = f.split('/').slice(2).join('/');
  const fp = f.split('/');
  const tp = topic.split('/');
  if (topic.startsWith('$') && (fp[0] === '+' || fp[0] === '#')) return false;
  for (let i = 0; i < fp.length; i++) {
    if (fp[i] === '#') return true;
    if (i >= tp.length) return false;
    if (fp[i] !== '+' && fp[i] !== tp[i]) return false;
  }
  return fp.length === tp.length;
}

/** Deep clone of JSON-ish data, preserving Buffers. */
function clone(v) {
  if (Buffer.isBuffer(v)) return Buffer.from(v);
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = clone(x);
    return o;
  }
  return v;
}

/** Deep merge: `over` wins; arrays replace. */
function deepMerge(base, over) {
  if (over === undefined) return clone(base);
  if (base == null || typeof base !== 'object' || Array.isArray(base) || Buffer.isBuffer(base)) return clone(over);
  if (over == null || typeof over !== 'object' || Array.isArray(over) || Buffer.isBuffer(over)) return clone(over);
  const out = clone(base);
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

/** Get a dotted path. */
function getPath(obj, p) {
  return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** Default clock (lib/clock.js may not exist yet; this mirrors its contract). */
const defaultClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
};

function getDefaultClock() {
  try {
    // eslint-disable-next-line global-require
    const c = require('../clock');
    if (c && typeof c.now === 'function') return c.default || c;
  } catch (e) {
    /* not there yet */
  }
  return defaultClock;
}

const nullLog = { debug() {}, info() {}, warn() {}, error() {} };

module.exports = {
  mkErr,
  isSecretRef,
  getSecret,
  getSecretString,
  createFileSecrets,
  createMemorySecrets,
  interpolate,
  topicMatches,
  clone,
  deepMerge,
  getPath,
  defaultClock,
  getDefaultClock,
  nullLog,
};
