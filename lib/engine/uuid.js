'use strict';
/**
 * Name-based UUIDs (RFC 4122 v3 / v5) for point identity (format §6, identity.uuid).
 */
const crypto = require('crypto');

/** @param {string} uuid */
function uuidBytes(uuid) {
  const hex = String(uuid).replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    const e = /** @type {Error & {code:string}} */ (new Error(`invalid namespace uuid: ${uuid}`));
    e.code = 'E_UUID';
    throw e;
  }
  return Buffer.from(hex, 'hex');
}

/**
 * @param {string} namespace  UUID string
 * @param {string} name
 * @param {'md5'|'sha1'} [algorithm]  md5 = v3 (NF services' derivation), sha1 = v5
 * @returns {string}
 */
function nameUuid(namespace, name, algorithm) {
  const algo = algorithm === 'sha1' ? 'sha1' : 'md5';
  const h = crypto.createHash(algo).update(uuidBytes(namespace)).update(Buffer.from(String(name), 'utf8')).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | (algo === 'sha1' ? 0x50 : 0x30);
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** @param {any} s */
function isUuid(s) {
  return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

module.exports = { nameUuid, isUuid };
