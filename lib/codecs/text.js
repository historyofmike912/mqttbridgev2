'use strict';

/**
 * Text codec: the tree is a string (docs/protocol-format.md §4).
 * Options: `encoding` (any Node Buffer encoding, default utf8).
 */

const { codecError, toBuffer } = require('./util');

const ENCODINGS = ['utf8', 'utf-8', 'latin1', 'ascii', 'utf16le', 'ucs2', 'base64', 'hex'];

function create(opts = {}) {
  const encoding = opts.encoding || 'utf8';
  if (!ENCODINGS.includes(encoding)) throw codecError('E_CODEC', `text: unknown encoding '${encoding}'`);
  return {
    type: 'text',
    contentType: 'text/plain',
    decode(buf) {
      return toBuffer(buf).toString(/** @type {BufferEncoding} */ (encoding));
    },
    encode(tree) {
      let s;
      if (tree == null) s = '';
      else if (typeof tree === 'string') s = tree;
      else if (typeof tree === 'object') s = JSON.stringify(tree);
      else s = String(tree);
      return Buffer.from(s, /** @type {BufferEncoding} */ (encoding));
    },
  };
}

module.exports = { create };
