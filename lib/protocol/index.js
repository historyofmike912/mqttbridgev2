'use strict';

/**
 * Public entry point for protocol definitions (docs/internals.md §4).
 *
 *   const { ProtocolRegistry, validateDefinition, runFixtures, exportDefinition } = require('./lib/protocol');
 */

const { ProtocolRegistry, parseText, DEFAULT_DIRS } = require('./registry');
const { compileDefinition, CompiledProtocol, setBackends, parseDuration } = require('./compile');
const { deepMerge, mergeDefinition, clean } = require('./merge');
const { createRules, schemaValidator } = require('./rules');
const { schemaErrors, formatAjvErrors, SCHEMA_PATH, SCHEMA_DIR } = require('./schema');
const jsonpath = require('./jsonpath');
const semver = require('./semver');

let defaultRegistry = null;

/** Lazily loaded registry over protocols/ and local/protocols/. */
function getDefaultRegistry() {
  if (!defaultRegistry) defaultRegistry = new ProtocolRegistry().loadSync();
  return defaultRegistry;
}

/**
 * Schema + compile check of a definition object.
 * A definition with `extends` is resolved against `opts.registry` (default:
 * the bundled + local registry) before validation.
 *
 * @param {object} obj
 * @param {{registry?: ProtocolRegistry, behaviors?: any, schemaDir?: string}} [opts]
 * @returns {{valid: boolean, errors: Array<{path: string, message: string, code?: string}>}}
 */
function validateDefinition(obj, opts = {}) {
  let reg = opts.registry;
  if (!reg) {
    if (obj && obj.extends) reg = getDefaultRegistry();
    else reg = new ProtocolRegistry({ dirs: [] });
  }
  const saved = { behaviors: reg.behaviors, schemaDir: reg.schemaDir };
  if (opts.behaviors) reg.behaviors = opts.behaviors;
  if (opts.schemaDir) reg.schemaDir = opts.schemaDir;
  try {
    const r = reg.check(obj);
    return { valid: r.valid, errors: r.errors };
  } finally {
    reg.behaviors = saved.behaviors;
    reg.schemaDir = saved.schemaDir;
  }
}

/**
 * Export a definition as YAML.
 * @param {string} id
 * @param {{flatten?: boolean, version?: string, registry?: ProtocolRegistry}} [opts]
 * @returns {string}
 */
function exportDefinition(id, opts = {}) {
  return (opts.registry || getDefaultRegistry()).exportDefinition(id, opts);
}

/**
 * Run a protocol's fixtures. Implemented by the engine (lib/engine/fixtures).
 * @param {CompiledProtocol} compiled
 * @param {object} [opts]
 * @returns {Promise<Array<{name: string, ok: boolean, diff: any, errors: any[]}>>}
 */
async function runFixtures(compiled, opts) {
  return require('../engine/fixtures').runFixtures(compiled, opts);
}

module.exports = {
  ProtocolRegistry,
  validateDefinition,
  runFixtures,
  exportDefinition,
  getDefaultRegistry,
  compileDefinition,
  CompiledProtocol,
  deepMerge,
  mergeDefinition,
  clean,
  createRules,
  schemaValidator,
  schemaErrors,
  formatAjvErrors,
  parseText,
  parseDuration,
  setBackends,
  jsonpath,
  semver,
  SCHEMA_PATH,
  SCHEMA_DIR,
  DEFAULT_DIRS,
};
