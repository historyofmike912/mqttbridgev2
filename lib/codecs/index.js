'use strict';

/**
 * Codec factory (docs/internals.md §3, docs/protocol-format.md §4).
 *
 *   const c = codecs.create({type: 'sparkplug_b', compression: 'gzip'});
 *   c.decode(buffer, {topic}) -> tree     // sync, throws E_DECODE
 *   c.encode(tree, {topic}) -> Buffer     // sync, throws E_ENCODE
 *   c.contentType
 */

const { codecError } = require('./util');

/** @type {Record<string, {create: (opts: object) => Codec}>} */
const TYPES = {
  json: require('./json'),
  text: require('./text'),
  raw: require('./raw'),
  sparkplug_b: require('./sparkplug_b'),
};

/**
 * @typedef {object} Codec
 * @property {string} type
 * @property {string} contentType
 * @property {(buf: Buffer|Uint8Array|string, ctx?: {topic?: string}) => any} decode
 * @property {(tree: any, ctx?: {topic?: string}) => Buffer} encode
 */

/**
 * @param {{type: string} & Record<string, any>} spec  a codec entry from a definition's `codecs:` block
 * @returns {Codec}
 */
function create(spec) {
  if (!spec || typeof spec !== 'object') throw codecError('E_CODEC', 'codec spec must be an object');
  const impl = TYPES[spec.type];
  if (!impl) throw codecError('E_CODEC', `unknown codec type '${spec.type}'`);
  const { type, ...opts } = spec;
  return impl.create(opts);
}

/** @returns {string[]} */
function listTypes() {
  return Object.keys(TYPES);
}

module.exports = { create, listTypes, types: TYPES };
