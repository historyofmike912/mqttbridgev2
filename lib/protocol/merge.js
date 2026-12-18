'use strict';

/**
 * Deep merge for `extends` and integration `overrides`
 * (docs/protocol-format.md §9):
 *
 * - objects merge key by key;
 * - scalars replace;
 * - arrays of objects that all have a string `name` merge by name: a matching
 *   element is deep-merged, a new one is appended, an element with
 *   `$remove: true` removes the match;
 * - other arrays replace;
 * - an object carrying `$replace: true` replaces the base object instead of
 *   merging into it.
 *
 * The `$remove` / `$replace` directives never survive into the result.
 * Inputs are not mutated.
 */

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) && !(v instanceof Date);
}

function isNamedArray(arr) {
  return Array.isArray(arr) && arr.every((x) => isPlainObject(x) && typeof x.name === 'string');
}

/**
 * Deep-clone a value, dropping `$replace` keys and `$remove`d named elements.
 * @template T
 * @param {T} v
 * @returns {T}
 */
function clean(v) {
  if (Array.isArray(v)) {
    const named = isNamedArray(v) && v.length > 0;
    const out = [];
    for (const x of v) {
      if (named && x.$remove === true) continue;
      out.push(clean(x));
    }
    return /** @type {any} */ (out);
  }
  if (isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v)) {
      if (k === '$replace') continue;
      if (k === '$remove' && v[k] === true) continue;
      out[k] = clean(v[k]);
    }
    return /** @type {any} */ (out);
  }
  return v;
}

/**
 * Merge `over` onto `base` per §9.
 * @param {*} base
 * @param {*} over
 * @returns {*}
 */
function deepMerge(base, over) {
  if (over === undefined) return clean(base);
  if (isPlainObject(over)) {
    if (over.$replace === true || !isPlainObject(base)) return clean(over);
    const out = {};
    for (const k of Object.keys(base)) out[k] = clean(base[k]);
    for (const k of Object.keys(over)) {
      if (k === '$replace') continue;
      out[k] = k in base ? deepMerge(base[k], over[k]) : clean(over[k]);
    }
    return out;
  }
  if (Array.isArray(over)) {
    if (Array.isArray(base) && isNamedArray(over) && isNamedArray(base) && (over.length > 0 || base.length > 0)) {
      const out = base.map(clean);
      for (const el of over) {
        const idx = out.findIndex((b) => b.name === el.name);
        if (el.$remove === true) {
          if (idx >= 0) out.splice(idx, 1);
          continue;
        }
        if (idx >= 0) out[idx] = deepMerge(out[idx], el);
        else out.push(clean(el));
      }
      return out;
    }
    return clean(over);
  }
  return over;
}

/**
 * Merge a child definition over its (already resolved) base. `metadata` is
 * never inherited; `metadata.extends` records the chain, nearest base first.
 * The `extends` key itself is dropped from the result.
 *
 * @param {object} base   resolved base definition
 * @param {object} child  child definition (raw)
 * @returns {object}
 */
function mergeDefinition(base, child) {
  const { metadata: _bm, extends: _be, ...baseRest } = base;
  const { metadata: cm, extends: _ce, ...childRest } = child;
  const merged = deepMerge(baseRest, childRest);
  const baseId = base.metadata && base.metadata.id;
  const baseChain = (base.metadata && Array.isArray(base.metadata.extends) && base.metadata.extends) || [];
  const metadata = clean(cm || {});
  metadata.extends = [baseId, ...baseChain].filter(Boolean);
  const out = {};
  // keep a conventional key order: apiVersion, kind, metadata first
  for (const k of ['apiVersion', 'kind']) if (k in merged) out[k] = merged[k];
  out.metadata = metadata;
  for (const k of Object.keys(merged)) if (!(k in out)) out[k] = merged[k];
  return out;
}

module.exports = { deepMerge, mergeDefinition, clean, isPlainObject };
