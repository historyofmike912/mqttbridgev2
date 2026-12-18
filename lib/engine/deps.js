'use strict';
/**
 * The engine's only integration points with the sibling modules (lib/template, lib/topic,
 * lib/codecs, lib/protocol, lib/connection, lib/behaviors). Everything is resolved lazily so
 * a missing module only fails the feature that needs it, with a clear error, and tests can
 * inject replacements through `new Engine({deps})` / `new Integration({deps})`.
 *
 * Contract assumptions (docs/internals.md):
 *   template.compileValue(str, {functions, path}) -> {evaluate(ctx): Promise<any>}
 *   template.compileTemplate(value, {functions, path}) -> {evaluate(ctx): Promise<any>}
 *   topic.compilePattern(str, {literals}) -> {match(topic) -> captures|null, filter}
 *   topic.combinePatterns(Pattern[]) -> Pattern (first match wins; .filters lists every filter)
 *   topic.dedupeFilters(string[]) -> string[]
 *   codecs.create(spec) -> {decode(buf, {topic}), encode(tree, {topic}), contentType}
 *   protocol/merge  -> function(base, over) | {merge|deepMerge}
 *   protocol/rules  -> {create|compile|compileRules(list) -> {check}} | {check(payload, ctx)}
 *   behaviors       -> {get(name) -> module}
 */
const { codedError } = require('./util');

/**
 * @param {string} rel  path relative to lib/
 * @param {string} what
 */
function load(rel, what) {
  try {
    return require(`../${rel}`);
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(rel.split('/').pop() || rel)) {
      throw codedError('E_DEPENDENCY', `${what} is not available (lib/${rel} is missing): ${err.message}`);
    }
    throw e;
  }
}

/** @param {any} mod */
function mergeFn(mod) {
  if (typeof mod === 'function') return mod;
  const fn = mod && (mod.merge || mod.deepMerge || mod.mergeDefinitions || mod.default);
  if (typeof fn !== 'function') throw codedError('E_DEPENDENCY', 'lib/protocol/merge does not export a merge function');
  return fn;
}

/**
 * Build a validator for a definition's `validation:` list over lib/protocol/rules.
 * @param {any} rulesMod
 * @param {any[]} list
 * @returns {{check(payload: any, ctx: any): Promise<any[]>}}
 */
function makeValidator(rulesMod, list) {
  const rules = Array.isArray(list) ? list : [];
  if (!rules.length) return { check: async () => [] };
  const factory = rulesMod && (rulesMod.create || rulesMod.compile || rulesMod.compileRules || rulesMod.createRules);
  if (typeof factory === 'function') {
    const v = factory.call(rulesMod, rules);
    if (v && typeof v.check === 'function') return { check: async (p, c) => (await v.check(p, c)) || [] };
    if (typeof v === 'function') return { check: (p, c) => v(p, c) || [] };
  }
  if (rulesMod && typeof rulesMod.check === 'function') {
    return { check: async (p, c) => (await rulesMod.check(p, Object.assign({ rules }, c))) || [] };
  }
  if (rulesMod && typeof rulesMod.runRules === 'function') {
    return { check: async (p, c) => (await rulesMod.runRules(rules, p, c)) || [] };
  }
  throw codedError('E_DEPENDENCY', 'lib/protocol/rules has no usable check API');
}

/**
 * @param {Record<string, any>} [overrides]
 */
function resolveDeps(overrides = {}) {
  /** @type {Record<string, any>} */
  const cache = {};
  const lazy = (key, rel, what) => () => {
    if (overrides[key] !== undefined) return overrides[key];
    if (!(key in cache)) cache[key] = load(rel, what);
    return cache[key];
  };
  const getters = {
    template: lazy('template', 'template', 'template engine'),
    topic: lazy('topic', 'topic', 'topic patterns'),
    codecs: lazy('codecs', 'codecs', 'codecs'),
    protocol: lazy('protocol', 'protocol', 'protocol registry'),
    connection: lazy('connection', 'connection', 'MQTT connection'),
    behaviors: lazy('behaviors', 'behaviors', 'behavior registry'),
    rules: lazy('rules', 'protocol/rules', 'validation rules'),
    mergeModule: lazy('merge', 'protocol/merge', 'protocol merge'),
    nfFake: lazy('nfFake', 'nf/fake', 'NF fake adapter'),
  };
  const deps = {};
  for (const [k, g] of Object.entries(getters)) Object.defineProperty(deps, k, { get: g, enumerable: true });
  Object.defineProperty(deps, 'merge', { get: () => mergeFn(getters.mergeModule()), enumerable: true });
  Object.defineProperty(deps, 'overrides', { value: overrides });
  return /** @type {any} */ (deps);
}

module.exports = { resolveDeps, makeValidator, mergeFn };
