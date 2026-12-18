'use strict';
/**
 * hpl.v1.Value protojson ↔ JS values, for the HTTP driver (driver.proto WriteValue.normalized).
 * protojson oneof names: null, boolean, unsigned, signed, real, double, octetString, characterString.
 */
const { codedError } = require('./util');

/**
 * @param {any} v  hpl Value JSON
 * @returns {{value: any, ts: number|undefined}}
 */
function fromHplValue(v) {
  if (v === undefined || v === null) return { value: null, ts: undefined };
  const ts = v.ts ? Date.parse(v.ts) : undefined;
  const pick = (...keys) => keys.find((k) => Object.prototype.hasOwnProperty.call(v, k));
  const k = pick('null', 'boolean', 'unsigned', 'signed', 'real', 'double', 'characterString', 'character_string', 'octetString', 'octet_string');
  let value;
  switch (k) {
    case undefined:
      // proto3 JSON omits zero values of a oneof only when unset; treat an empty Value as null.
      value = null;
      break;
    case 'null': value = null; break;
    case 'boolean': value = v.boolean === true || v.boolean === 'true'; break;
    case 'unsigned':
    case 'signed':
    case 'real':
    case 'double': {
      const n = Number(v[k]);
      if (typeof v[k] === 'string' && /^(NaN|Infinity|-Infinity)$/.test(v[k])) value = Number(v[k]);
      else value = n;
      break;
    }
    case 'characterString':
    case 'character_string': value = String(v[k]); break;
    case 'octetString':
    case 'octet_string': value = Buffer.from(String(v[k]), 'base64').toString('base64'); break;
    default:
      throw codedError('E_VALUE', 'unsupported hpl value');
  }
  return { value, ts: Number.isNaN(ts) ? undefined : ts };
}

/**
 * @param {any} value @param {number} [ts]
 */
function toHplValue(value, ts) {
  const out = {};
  if (ts !== undefined) out.ts = new Date(ts).toISOString();
  if (value === null || value === undefined) out.null = true;
  else if (typeof value === 'boolean') out.boolean = value;
  else if (typeof value === 'number') out.real = value; // the form verified against NF 3.10.9 (spike S1)
  else out.characterString = typeof value === 'string' ? value : JSON.stringify(value);
  return out;
}

module.exports = { fromHplValue, toHplValue };
