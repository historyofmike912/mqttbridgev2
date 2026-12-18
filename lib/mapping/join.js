'use strict';
/**
 * The mapping join (Electracom relational model, internals "Integration"):
 * - an asset row matches a device: by its `match` predicate over point attributes when it has one,
 *   otherwise by `asset.device === p.device`;
 * - a point template matches a point by asset subtype (`template.subtype` vs `asset.subtype`)
 *   plus its own `match` predicate.
 * Matched rows become `p.asset` and `p.map`. First match wins (row order).
 *
 * Match predicate values: a string (exact), an array (any of), "*" (attribute present and
 * non-empty), "/regex/flags", or {regex, flags} / {exists: bool} / {in: [...]}.
 * Keys address view fields (`class`, `name`, `device`, `units`), attributes (`equipRef`), or other
 * layers (`model.equipRef`). A plain key falls back to `model.<key>`.
 */

/** @param {any} v */
function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Look up a match key on a PointView.
 * @param {any} p @param {string} key
 */
function lookup(p, key) {
  if (!p) return undefined;
  const attrs = p.attrs || {};
  if (key in attrs) return attrs[key];
  if (['class', 'name', 'device', 'units', 'layer', 'uuid', 'externalName'].includes(key) && p[key] !== undefined && p[key] !== null) return p[key];
  if (key === 'markers') return p.markers;
  if (`model.${key}` in attrs) return attrs[`model.${key}`];
  if (key.startsWith('model.') && attrs[key.slice(6)] !== undefined && p.layer === 'model') return attrs[key.slice(6)];
  if (p[key] !== undefined && typeof p[key] !== 'object') return p[key];
  return undefined;
}

/** @param {string} s */
function regexFrom(s) {
  const m = /^\/(.*)\/([a-z]*)$/.exec(s);
  return m ? new RegExp(m[1], m[2]) : null;
}

/**
 * @param {any} actual @param {any} expected
 */
function valueMatches(actual, expected) {
  if (Array.isArray(actual)) return actual.some((a) => valueMatches(a, expected));
  if (expected === undefined || expected === null || expected === '') return true;
  if (Array.isArray(expected)) return expected.some((e) => valueMatches(actual, e));
  if (isObj(expected)) {
    if ('exists' in expected) return expected.exists ? actual !== undefined && actual !== null && actual !== '' : actual === undefined || actual === null || actual === '';
    if ('in' in expected) return valueMatches(actual, expected.in);
    if ('regex' in expected) return actual !== undefined && actual !== null && new RegExp(expected.regex, expected.flags || '').test(String(actual));
    if ('eq' in expected) return valueMatches(actual, expected.eq);
    return false;
  }
  if (actual === undefined || actual === null) return false;
  if (expected === '*') return actual !== '';
  if (typeof expected === 'string') {
    const re = regexFrom(expected);
    if (re) return re.test(String(actual));
  }
  return String(actual) === String(expected);
}

/**
 * @param {Record<string, any>|undefined} match
 * @param {any} p
 */
function predicateMatches(match, p) {
  if (!isObj(match)) return true;
  for (const [k, expected] of Object.entries(match)) {
    if (!valueMatches(lookup(p, k), expected)) return false;
  }
  return true;
}

/** @param {any} row */
function hasMatch(row) {
  return isObj(row.match) && Object.keys(row.match).length > 0;
}

/**
 * @param {any[]} assets @param {any} p PointView
 * @returns {any|null}
 */
function matchAsset(assets, p) {
  if (!Array.isArray(assets)) return null;
  for (const a of assets) {
    if (!a) continue;
    if (hasMatch(a)) {
      if (predicateMatches(a.match, p)) return a;
    } else if (a.device !== undefined && p.device !== undefined && String(a.device) === String(p.device)) {
      return a;
    }
  }
  return null;
}

/**
 * @param {any[]} templates @param {any} p @param {any|null} asset
 * @returns {any|null}
 */
function matchPointTemplate(templates, p, asset) {
  if (!Array.isArray(templates)) return null;
  const subtype = asset ? asset.subtype ?? asset.type ?? asset.assetType : undefined;
  for (const t of templates) {
    if (!t) continue;
    if (t.subtype !== undefined && t.subtype !== null && t.subtype !== '' && t.subtype !== '*') {
      if (subtype === undefined || String(subtype) !== String(t.subtype)) continue;
    }
    if (!hasMatch(t) && (t.subtype === undefined || t.subtype === '' || t.subtype === '*')) continue; // a template must say something
    if (predicateMatches(t.match, p)) return t;
  }
  return null;
}

/**
 * Join one point against an integration mapping.
 * @param {{assets?: any[], pointTemplates?: any[]}} mapping
 * @param {any} p PointView (with `device` already computed)
 * @returns {{asset: any|null, map: any|null}}
 */
function joinPoint(mapping, p) {
  const m = mapping || {};
  const asset = matchAsset(m.assets, p);
  const map = matchPointTemplate(m.pointTemplates, p, asset);
  return { asset, map };
}

module.exports = { joinPoint, matchAsset, matchPointTemplate, predicateMatches, lookup };
