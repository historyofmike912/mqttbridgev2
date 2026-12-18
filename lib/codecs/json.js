'use strict';

/**
 * JSON codec (docs/protocol-format.md §4).
 *
 * Options:
 * - `numbers`: `native` (default) — plain JS doubles, exactly what JSON.parse
 *   gives. `safe` — on decode, integers outside the safe-integer range become
 *   decimal strings (the same rule the Sparkplug codec uses for Int64), so no
 *   precision is silently lost; on encode, BigInt values and `{$number: "123"}`
 *   wrappers are written as bare JSON numbers.
 * - `nan`: what to do with NaN / ±Infinity. On encode JSON cannot represent
 *   them: `drop` (default) removes the key or array element, `null` writes
 *   null, `error` throws E_ENCODE. On decode, non-standard `NaN`, `Infinity`
 *   and `-Infinity` tokens (emitted by some devices) are accepted and given
 *   the same treatment.
 * - `pretty`: indent output (number of spaces), default compact.
 * - `encoding`: text encoding, default utf8.
 */

const { codecError, toBuffer } = require('./util');

const NAN_SENTINEL = '\u0000nf-nan\u0000';
const BIG_PREFIX = '\u0000nf-big\u0000';

/**
 * Replace bare NaN / Infinity / -Infinity tokens outside strings with a
 * sentinel string, so JSON.parse accepts the text.
 * @param {string} text
 */
function quoteNonFinite(text) {
  let out = '';
  let i = 0;
  let changed = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    let m;
    if ((m = /^-?(NaN|Infinity)/.exec(text.slice(i, i + 9)))) {
      out += JSON.stringify(NAN_SENTINEL);
      i += m[0].length;
      changed = true;
      continue;
    }
    out += ch;
    i++;
  }
  return changed ? out : null;
}

/**
 * Quote integer literals that are not safe integers, outside strings.
 * @param {string} text
 */
function quoteBigInts(text) {
  let out = '';
  let i = 0;
  let changed = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
      if (m) {
        const lit = m[0];
        if (!m[1] && !m[2] && !Number.isSafeInteger(Number(lit))) {
          out += JSON.stringify(BIG_PREFIX + lit);
          changed = true;
        } else {
          out += lit;
        }
        i += lit.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return changed ? out : text;
}

/**
 * Walk a decoded tree applying the NaN policy and unwrapping big ints.
 * Returns `undefined` for values to drop.
 */
function fixDecoded(v, nan) {
  if (typeof v === 'string') {
    if (v === NAN_SENTINEL) {
      if (nan === 'error') throw codecError('E_DECODE', 'payload contains NaN/Infinity');
      return nan === 'null' ? null : undefined;
    }
    if (v.startsWith(BIG_PREFIX)) return v.slice(BIG_PREFIX.length);
    return v;
  }
  if (Array.isArray(v)) {
    const out = [];
    for (const x of v) {
      const y = fixDecoded(x, nan);
      if (y !== undefined) out.push(y);
    }
    return out;
  }
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) {
      const y = fixDecoded(v[k], nan);
      if (y !== undefined) out[k] = y;
    }
    return out;
  }
  return v;
}

/**
 * Prepare a tree for JSON.stringify: apply NaN policy, convert Buffers,
 * BigInts and `{$number}` wrappers.
 */
function prepEncode(v, nan, path) {
  if (typeof v === 'number') {
    if (Number.isFinite(v)) return v;
    if (nan === 'error') throw codecError('E_ENCODE', `non-finite number at ${path || '$'}`, { path });
    return nan === 'null' ? null : undefined;
  }
  if (typeof v === 'bigint') return BIG_PREFIX + v.toString();
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (Buffer.isBuffer(v)) return v.toString('base64');
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) {
    const out = [];
    v.forEach((x, i) => {
      const y = prepEncode(x, nan, `${path || '$'}[${i}]`);
      if (y !== undefined) out.push(y);
    });
    return out;
  }
  if (v && typeof v === 'object') {
    if (Object.keys(v).length === 1 && typeof v.$number === 'string' && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v.$number)) {
      return BIG_PREFIX + v.$number;
    }
    const out = {};
    for (const k of Object.keys(v)) {
      const y = prepEncode(v[k], nan, `${path || '$'}.${k}`);
      if (y !== undefined) out[k] = y;
    }
    return out;
  }
  return v;
}

/**
 * @param {{numbers?: 'native'|'safe', nan?: 'drop'|'null'|'error', pretty?: number, encoding?: BufferEncoding}} [opts]
 */
function create(opts = {}) {
  const numbers = opts.numbers || 'native';
  const nan = opts.nan || 'drop';
  const encoding = opts.encoding || 'utf8';
  if (!['native', 'safe'].includes(numbers)) throw codecError('E_CODEC', `json: unknown numbers policy '${numbers}'`);
  if (!['drop', 'null', 'error'].includes(nan)) throw codecError('E_CODEC', `json: unknown nan policy '${nan}'`);

  return {
    type: 'json',
    contentType: 'application/json',
    decode(buf) {
      const b = toBuffer(buf);
      let text = b.toString(encoding);
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      if (text.trim() === '') throw codecError('E_DECODE', 'empty JSON payload');
      let src = text;
      const q = quoteNonFinite(src);
      if (q !== null) src = q;
      if (numbers === 'safe') src = quoteBigInts(src);
      let tree;
      try {
        tree = JSON.parse(src);
      } catch (e) {
        throw codecError('E_DECODE', `invalid JSON: ${e.message}`);
      }
      if (q !== null || numbers === 'safe') tree = fixDecoded(tree, nan);
      return tree;
    },
    encode(tree) {
      const prepared = prepEncode(tree, nan, '');
      let text = JSON.stringify(prepared === undefined ? null : prepared, null, opts.pretty || undefined);
      if (text.includes(BIG_PREFIX.slice(1, -1))) {
        // "\u0000nf-big\u0000123" was JSON-escaped as "\\u0000nf-big\\u0000123"
        text = text.replace(/"\\u0000nf-big\\u0000(-?[0-9.eE+-]+)"/g, '$1');
      }
      return Buffer.from(text, encoding);
    },
  };
}

module.exports = { create };
