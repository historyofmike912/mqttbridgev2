'use strict';

/**
 * Shared helpers for codecs.
 */

/**
 * @param {string} code  E_DECODE | E_ENCODE | E_CODEC
 * @param {string} message
 * @param {object} [fields]
 * @returns {Error & {code: string}}
 */
function codecError(code, message, fields) {
  const err = /** @type {Error & {code: string}} */ (new Error(message));
  err.code = code;
  if (fields) Object.assign(err, fields);
  return err;
}

/**
 * Coerce a payload argument to a Buffer.
 * @param {Buffer|Uint8Array|string|ArrayBuffer} buf
 * @returns {Buffer}
 */
function toBuffer(buf) {
  if (Buffer.isBuffer(buf)) return buf;
  if (buf instanceof Uint8Array) return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf instanceof ArrayBuffer) return Buffer.from(buf);
  if (typeof buf === 'string') return Buffer.from(buf, 'utf8');
  if (buf == null) return Buffer.alloc(0);
  throw codecError('E_DECODE', `expected bytes, got ${typeof buf}`);
}

/** @param {Buffer} b */
function isGzip(b) {
  return b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
}

module.exports = { codecError, toBuffer, isGzip };
