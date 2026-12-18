'use strict';

/**
 * JSONPath-lite (docs/protocol-format.md §10):
 *   $            the root
 *   .key  ['key']  child
 *   ..key        recursive descent: every `key` at any depth
 *   ..*          every descendant value
 *   [*]  .*      every element / member
 *   [n]          array index (negative counts from the end)
 *
 * query(doc, path) -> [{path, value}] where `path` is the concrete location,
 * e.g. `$.points[0].Datapoint`.
 */

const { codedError } = require('./paths');

const cache = new Map();

/**
 * @param {string} src
 * @returns {Array<{t: 'child'|'desc'|'all'|'index', key?: string, n?: number}>}
 */
function parse(src) {
  if (cache.has(src)) return cache.get(src);
  if (typeof src !== 'string' || src[0] !== '$') throw codedError('E_JSONPATH', `JSONPath must start with $: ${src}`);
  const toks = [];
  let i = 1;
  const name = () => {
    const m = /^[^.[\]]+/.exec(src.slice(i));
    if (!m) throw codedError('E_JSONPATH', `expected a name at ${i} in ${src}`);
    i += m[0].length;
    return m[0];
  };
  const bracket = () => {
    // at '['
    i++;
    let tok;
    if (src[i] === '*') {
      i++;
      tok = { t: 'all' };
    } else if (src[i] === "'" || src[i] === '"') {
      const q = src[i];
      let j = i + 1;
      let s = '';
      while (j < src.length && src[j] !== q) {
        if (src[j] === '\\' && j + 1 < src.length) j++;
        s += src[j++];
      }
      if (src[j] !== q) throw codedError('E_JSONPATH', `unterminated string in ${src}`);
      i = j + 1;
      tok = { t: 'child', key: s };
    } else {
      const m = /^-?\d+/.exec(src.slice(i));
      if (!m) throw codedError('E_JSONPATH', `bad bracket at ${i} in ${src}`);
      i += m[0].length;
      tok = { t: 'index', n: Number(m[0]) };
    }
    if (src[i] !== ']') throw codedError('E_JSONPATH', `expected ] at ${i} in ${src}`);
    i++;
    return tok;
  };
  while (i < src.length) {
    if (src.startsWith('..', i)) {
      i += 2;
      if (src[i] === '*') {
        i++;
        toks.push({ t: 'desc' }, { t: 'all' });
      } else if (src[i] === '[') {
        toks.push({ t: 'desc' }, bracket());
      } else {
        toks.push({ t: 'desc' }, { t: 'child', key: name() });
      }
    } else if (src[i] === '.') {
      i++;
      if (src[i] === '*') {
        i++;
        toks.push({ t: 'all' });
      } else toks.push({ t: 'child', key: name() });
    } else if (src[i] === '[') {
      toks.push(bracket());
    } else {
      throw codedError('E_JSONPATH', `unexpected '${src[i]}' at ${i} in ${src}`);
    }
  }
  cache.set(src, toks);
  return toks;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
function childPath(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  return IDENT.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function isContainer(v) {
  return v !== null && typeof v === 'object';
}

/** Every node in pre-order, including the start node. */
function descendants(node, out) {
  out.push(node);
  const v = node.value;
  if (Array.isArray(v)) v.forEach((x, i) => descendants({ path: childPath(node.path, i), value: x }, out));
  else if (isContainer(v)) for (const k of Object.keys(v)) descendants({ path: childPath(node.path, k), value: v[k] }, out);
  return out;
}

/**
 * @param {*} doc
 * @param {string} path
 * @returns {Array<{path: string, value: any}>}
 */
function query(doc, path) {
  const toks = parse(path);
  let nodes = [{ path: '$', value: doc }];
  for (const tok of toks) {
    const next = [];
    if (tok.t === 'desc') {
      for (const n of nodes) descendants(n, next);
    } else if (tok.t === 'child') {
      for (const n of nodes) {
        if (isContainer(n.value) && !Array.isArray(n.value) && Object.prototype.hasOwnProperty.call(n.value, tok.key)) {
          next.push({ path: childPath(n.path, tok.key), value: n.value[tok.key] });
        }
      }
    } else if (tok.t === 'all') {
      for (const n of nodes) {
        const v = n.value;
        if (Array.isArray(v)) v.forEach((x, i) => next.push({ path: childPath(n.path, i), value: x }));
        else if (isContainer(v)) for (const k of Object.keys(v)) next.push({ path: childPath(n.path, k), value: v[k] });
      }
    } else if (tok.t === 'index') {
      for (const n of nodes) {
        if (!Array.isArray(n.value)) continue;
        const idx = tok.n < 0 ? n.value.length + tok.n : tok.n;
        if (idx >= 0 && idx < n.value.length) next.push({ path: childPath(n.path, idx), value: n.value[idx] });
      }
    }
    nodes = next;
  }
  // `..key` after descendants can visit the same node twice only via
  // overlapping desc tokens; dedupe by path.
  const seen = new Set();
  return nodes.filter((n) => (seen.has(n.path) ? false : (seen.add(n.path), true)));
}

module.exports = { query, parse };
