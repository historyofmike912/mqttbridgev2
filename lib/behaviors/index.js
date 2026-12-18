'use strict';
/**
 * Behavior registry (internals §7). Maps behavior names to modules under lib/behaviors/.
 * Modules load lazily, so a missing behavior fails only the integrations that use it, with a
 * clear E_BEHAVIOR error. Plugins and tests can register extra behaviors with register().
 */

/** v1 catalogue: name → module file (relative to this directory). */
const CATALOGUE = {
  // engine-owned
  scheduler: './scheduler',
  pinned_names: './pinned_names',
  writeback: './writeback',
  outbound_writes: './outbound_writes',
  store_and_forward: './store_and_forward',
  // sparkplug
  sequence: './sequence',
  alias_table: './alias_table',
  birth_certificates: './birth_certificates',
  session_death: './session_death',
  host_state: './host_state',
  // udmi
  document: './document',
  config_apply: './config_apply',
};

/** @type {Map<string, any>} */
const registered = new Map();
/** @type {Map<string, any>} */
const cache = new Map();

/**
 * @param {string} name
 * @returns {{name: string, roles?: string[], optionsSchema?: object, create: Function}}
 */
function get(name) {
  if (registered.has(name)) return registered.get(name);
  if (cache.has(name)) return cache.get(name);
  const rel = CATALOGUE[name];
  if (!rel) {
    const e = /** @type {Error & {code: string}} */ (new Error(`unknown behavior '${name}' (known: ${list().join(', ')})`));
    e.code = 'E_BEHAVIOR';
    throw e;
  }
  let mod;
  try {
    mod = require(rel);
  } catch (err) {
    const e = /** @type {Error & {code: string, cause?: any}} */ (new Error(
      /** @type {any} */ (err).code === 'MODULE_NOT_FOUND' && String(/** @type {any} */ (err).message).includes(rel.slice(2))
        ? `behavior '${name}' is not available: lib/behaviors/${rel.slice(2)}.js is missing`
        : `behavior '${name}' failed to load: ${/** @type {Error} */ (err).message}`,
    ));
    e.code = 'E_BEHAVIOR';
    e.cause = err;
    throw e;
  }
  if (!mod || typeof mod.create !== 'function') {
    const e = /** @type {Error & {code: string}} */ (new Error(`behavior '${name}' does not export create()`));
    e.code = 'E_BEHAVIOR';
    throw e;
  }
  cache.set(name, mod);
  return mod;
}

/** @param {string} name */
function has(name) {
  try {
    get(name);
    return true;
  } catch {
    return false;
  }
}

/** Names in the catalogue plus registered ones. */
function list() {
  return [...new Set([...Object.keys(CATALOGUE), ...registered.keys()])];
}

/** Names whose module is present and loads. */
function available() {
  return list().filter(has);
}

/**
 * @param {string} name
 * @param {{create: Function}} mod
 */
function register(name, mod) {
  registered.set(name, mod);
}

/** @param {string} name */
function unregister(name) {
  registered.delete(name);
}

module.exports = { get, has, list, available, register, unregister, CATALOGUE };
