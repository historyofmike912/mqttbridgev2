'use strict';

/**
 * Raw codec: the tree is `{base64: "..."}` (docs/protocol-format.md §4).
 * Encode also accepts a Buffer, `{hex}`, or a plain string (utf8 bytes).
 */

const { codecError, toBuffer } = require('./util');

function create() {
  return {
    type: 'raw',
    contentType: 'application/octet-stream',
    decode(buf) {
      return { base64: toBuffer(buf).toString('base64') };
    },
    encode(tree) {
      if (tree == null) return Buffer.alloc(0);
      if (Buffer.isBuffer(tree) || tree instanceof Uint8Array) return toBuffer(tree);
      if (typeof tree === 'string') return Buffer.from(tree, 'utf8');
      if (typeof tree === 'object') {
        if (typeof tree.base64 === 'string') return Buffer.from(tree.base64, 'base64');
        if (typeof tree.hex === 'string') return Buffer.from(tree.hex.replace(/\s+/g, ''), 'hex');
      }
      throw codecError('E_ENCODE', 'raw: expected {base64}, {hex}, a string or bytes');
    },
  };
}

module.exports = { create };
