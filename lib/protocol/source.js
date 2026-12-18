'use strict';
/**
 * Protocol source text helpers: parse YAML/JSON text and map definition paths back to source
 * lines, so errors can point at a line (admin validate/import-protocol/check-draft).
 */
const YAML = require('yaml');

/**
 * Parse protocol text (YAML or JSON).
 * @param {string} text
 * @returns {{obj?: any, doc?: any, error?: {path: string, message: string, line?: number}}}
 */
function parseProtocolText(text) {
  try {
    const doc = YAML.parseDocument(String(text || ''), { prettyErrors: true });
    if (doc.errors && doc.errors.length) {
      const e = doc.errors[0];
      return { error: { path: '', message: e.message.split('\n')[0], line: e.linePos && e.linePos[0] ? e.linePos[0].line : undefined } };
    }
    doc.__source = String(text || '');
    return { obj: doc.toJS(), doc };
  } catch (e) {
    return { error: { path: '', message: /** @type {Error} */ (e).message } };
  }
}

/**
 * Best-effort source line of a definition path like `roles.edge.outbound[0].topic`. Falls back
 * to the nearest parent that exists in the document.
 * @param {any} doc yaml Document (from parseProtocolText) @param {string} p
 * @returns {number|undefined}
 */
function lineOf(doc, p) {
  if (!doc || !p) return undefined;
  try {
    const keys = [];
    for (const part of String(p).split('.')) {
      const m = /^([^[\]]+)((?:\[\d+\])*)$/.exec(part);
      if (!m) return undefined;
      keys.push(m[1]);
      for (const idx of m[2].match(/\d+/g) || []) keys.push(Number(idx));
    }
    for (let n = keys.length; n > 0; n--) {
      const node = doc.getIn(keys.slice(0, n), true);
      if (node && node.range) return lineFromOffset(doc, node.range[0]);
      // a scalar or collection without its own range: use the pair's key
      const parent = n > 1 ? doc.getIn(keys.slice(0, n - 1), true) : doc.contents;
      const pair = parent && Array.isArray(parent.items) ? parent.items.find((it) => it && it.key && (it.key.value ?? it.key) === keys[n - 1]) : null;
      if (pair && pair.key && pair.key.range) return lineFromOffset(doc, pair.key.range[0]);
    }
  } catch { /* ignore */ }
  return undefined;
}

/** @param {any} doc @param {number} offset */
function lineFromOffset(doc, offset) {
  const src = doc.__source || '';
  if (!src) return undefined;
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

module.exports = { parseProtocolText, lineOf };
