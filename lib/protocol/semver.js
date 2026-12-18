'use strict';

/**
 * Minimal semver: parse, compare, and range matching for the forms used in
 * integration protocol refs: `1.2.3`, `^1`, `^1.2`, `~1.2.3`, `1.x`, `1`,
 * `*`, `>=1.2.0`, `<2`, and space-separated conjunctions (`>=1.2 <2`).
 */

const RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** @returns {{major: number, minor: number, patch: number, pre: string[]}|null} */
function parse(v) {
  const m = RE.exec(String(v).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}

function compare(a, b) {
  const x = typeof a === 'string' ? parse(a) : a;
  const y = typeof b === 'string' ? parse(b) : b;
  if (!x || !y) return String(a).localeCompare(String(b));
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length && !y.pre.length) return 0;
  if (!x.pre.length) return 1;
  if (!y.pre.length) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return +p < +q ? -1 : 1;
    if (pn) return -1;
    if (qn) return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** Parse a partial version `1`, `1.2`, `1.x`, `1.2.3` → {parts, n}. */
function partial(s) {
  const segs = s.split('.');
  const parts = [];
  for (const seg of segs) {
    if (seg === 'x' || seg === 'X' || seg === '*') break;
    if (!/^\d+$/.test(seg)) {
      const full = parse(s);
      if (full) return { parts: [full.major, full.minor, full.patch], n: 3, pre: full.pre };
      return null;
    }
    parts.push(+seg);
  }
  return { parts, n: parts.length, pre: [] };
}

function lowerBound(p) {
  return { major: p.parts[0] || 0, minor: p.parts[1] || 0, patch: p.parts[2] || 0, pre: p.pre || [] };
}

function satisfiesOne(v, comp) {
  if (comp === '' || comp === '*' || comp === 'x' || comp === 'latest') return true;
  let m;
  if ((m = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(comp))) {
    const op = m[1] || '';
    const p = partial(m[2]);
    if (!p) return false;
    const lo = lowerBound(p);
    const c = compare(v, lo);
    switch (op) {
      case '>=':
        return c >= 0;
      case '>':
        return c > 0;
      case '<':
        return c < 0;
      case '<=':
        return c <= 0;
      case '^': {
        if (c < 0) return false;
        if (p.parts[0] > 0 || p.n === 1) return v.major === lo.major;
        if (p.parts[1] > 0 || p.n === 2) return v.major === 0 && v.minor === lo.minor;
        return v.major === 0 && v.minor === 0 && v.patch === lo.patch;
      }
      case '~':
        if (c < 0) return false;
        if (p.n === 1) return v.major === lo.major;
        return v.major === lo.major && v.minor === lo.minor;
      default:
        // exact or partial (x-range)
        if (p.n === 3) return c === 0;
        if (p.n === 0) return true;
        if (p.n === 1) return v.major === lo.major;
        return v.major === lo.major && v.minor === lo.minor;
    }
  }
  return false;
}

/**
 * @param {string} version
 * @param {string} [range]
 */
function satisfies(version, range) {
  if (range === undefined || range === null) return true;
  const v = parse(version);
  if (!v) return String(version) === String(range);
  return String(range)
    .split('||')
    .some((alt) => alt.trim().split(/\s+/).every((comp) => satisfiesOne(v, comp)));
}

module.exports = { parse, compare, satisfies };
