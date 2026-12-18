'use strict';

/**
 * JSON path helpers for error reporting. Definition paths use the dotted form
 * from docs/internals.md §1: `roles.edge.outbound[0].payload.points`.
 */

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * @param {string} base
 * @param {string|number} key
 */
function join(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  if (IDENT.test(key)) return base ? `${base}.${key}` : key;
  return `${base}[${JSON.stringify(key)}]`;
}

/**
 * Convert an ajv instancePath (`/roles/edge/outbound/0/topic`) to the dotted form.
 * @param {string} pointer
 */
function fromPointer(pointer) {
  if (!pointer) return '';
  return pointer
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((acc, seg) => join(acc, /^\d+$/.test(seg) ? Number(seg) : seg), '');
}

/**
 * Error object with a code and extra fields.
 * @param {string} code
 * @param {string} message
 * @param {object} [fields]
 */
function codedError(code, message, fields) {
  const e = /** @type {any} */ (new Error(message));
  e.code = code;
  if (fields) Object.assign(e, fields);
  return e;
}

module.exports = { join, fromPointer, codedError };
