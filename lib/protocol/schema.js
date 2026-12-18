'use strict';

/**
 * JSON Schema validation of definitions against
 * protocols/schema/protocol.schema.json (draft 2020-12), with ajv errors
 * turned into `{path, message}` using dotted definition paths.
 */

const path = require('path');
const { join, fromPointer } = require('./paths');

const SCHEMA_DIR = path.resolve(__dirname, '..', '..', 'protocols', 'schema');
const SCHEMA_PATH = path.join(SCHEMA_DIR, 'protocol.schema.json');

let validator = null;

function getValidator() {
  if (!validator) {
    const Ajv2020 = require('ajv/dist/2020');
    const ajv = new Ajv2020({
      allErrors: true,
      verbose: true,
      strict: true,
      strictRequired: false,
      allowUnionTypes: true,
    });
    require('ajv-formats')(ajv);
    validator = ajv.compile(require(SCHEMA_PATH));
  }
  return validator;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...new Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[m][n];
}

function suggest(word, candidates) {
  let best = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const dist = levenshtein(word.toLowerCase(), c.toLowerCase());
    if (dist < bestD) {
      bestD = dist;
      best = c;
    }
  }
  return best && bestD <= Math.max(2, Math.floor(word.length / 3)) ? best : null;
}

function describeType(t) {
  return Array.isArray(t) ? t.join(' or ') : t;
}

/**
 * Convert ajv errors to `{path, message}`.
 * @param {import('ajv').ErrorObject[]|null|undefined} ajvErrors
 * @param {string} [basePath]  prefix for every path
 * @returns {Array<{path: string, message: string}>}
 */
function formatAjvErrors(ajvErrors, basePath = '') {
  if (!ajvErrors || !ajvErrors.length) return [];
  const prefix = (p) => {
    if (!basePath) return p;
    if (!p) return basePath;
    return p.startsWith('[') ? basePath + p : `${basePath}.${p}`;
  };
  const errs = ajvErrors.filter((e) => e.keyword !== 'if');

  // Paths that have a failing combinator (oneOf/anyOf)
  const combinators = new Set(errs.filter((e) => e.keyword === 'oneOf' || e.keyword === 'anyOf').map((e) => e.instancePath));
  const hasDeeper = (p) => errs.some((e) => e.instancePath !== p && e.instancePath.startsWith(p + '/') && e.keyword !== 'oneOf' && e.keyword !== 'anyOf');

  const out = [];
  const seen = new Set();
  const push = (p, message) => {
    const key = `${p}\u0000${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path: prefix(p), message });
  };

  const collapsed = new Set();
  for (const e of errs) {
    const ip = e.instancePath;
    const p = fromPointer(ip);
    if (e.propertyName !== undefined && e.keyword !== 'propertyNames') {
      if (e.keyword === 'not') push(join(p, e.propertyName), `property '${e.propertyName}' is not allowed here`);
      else push(join(p, e.propertyName), `invalid name: ${e.keyword === 'pattern' ? `must match ${e.params.pattern}` : e.message}`);
      continue;
    }
    if (combinators.has(ip) && e.keyword !== 'additionalProperties' && e.keyword !== 'required') {
      if (collapsed.has(ip)) continue;
      if (hasDeeper(ip)) {
        // A branch matched the shape but failed inside; report the inner errors only.
        continue;
      }
      collapsed.add(ip);
      const alts = [];
      for (const x of errs.filter((y) => y.instancePath === ip)) {
        if (x.keyword === 'type') alts.push(describeType(x.params.type));
        else if (x.keyword === 'enum') alts.push(x.params.allowedValues.map((v) => JSON.stringify(v)).join(', '));
        else if (x.keyword === 'const') alts.push(JSON.stringify(x.params.allowedValue));
        else if (x.keyword === 'pattern') alts.push(patternMessage(x).replace(/^must /, ''));
      }
      const uniq = [...new Set(alts)];
      push(p, uniq.length ? `must be ${uniq.join(' | ')}` : e.message || 'is invalid');
      continue;
    }
    switch (e.keyword) {
      case 'additionalProperties': {
        const prop = e.params.additionalProperty;
        const known = e.parentSchema && e.parentSchema.properties ? Object.keys(e.parentSchema.properties) : [];
        const s = suggest(prop, known);
        push(join(p, prop), `unknown property '${prop}'${s ? ` (did you mean '${s}'?)` : ''}`);
        break;
      }
      case 'required':
        push(join(p, e.params.missingProperty), 'is required');
        break;
      case 'enum':
        push(p, `must be one of: ${e.params.allowedValues.map((v) => JSON.stringify(v)).join(', ')}`);
        break;
      case 'const':
        push(p, `must be ${JSON.stringify(e.params.allowedValue)}`);
        break;
      case 'type':
        push(p, `must be ${describeType(e.params.type)}`);
        break;
      case 'pattern':
        push(p, patternMessage(e));
        break;
      case 'propertyNames':
        // the offending name is reported by the nested error
        break;
      case 'not':
        if (/propertyNames/.test(e.schemaPath)) {
          push(p, `property '${e.data}' is not allowed here`);
        } else push(p, e.message || 'is not allowed');
        break;
      default:
        if (/propertyNames/.test(e.schemaPath) && e.propertyName) {
          push(join(p, e.propertyName), `invalid name: ${e.message}`);
        } else {
          push(p, e.message || `failed ${e.keyword}`);
        }
    }
  }
  return out;
}

function patternMessage(e) {
  if (/\$defs\/expression/.test(e.schemaPath) || (e.parentSchema && e.parentSchema.pattern === '^\\s*\\{\\{[\\s\\S]*\\}\\}\\s*$')) {
    return 'must be a single {{ expression }} (raw JSONata without braces is not accepted)';
  }
  if (e.parentSchema && e.parentSchema.description && /^(Registry id|Parameter name|Route name)/.test(e.parentSchema.description)) {
    return `${e.message} (${e.parentSchema.description.split('.')[0].toLowerCase()})`;
  }
  return e.message;
}

/**
 * Validate a resolved definition against the protocol schema.
 * @param {object} def
 * @returns {Array<{path: string, message: string, code: string}>}
 */
function schemaErrors(def) {
  const v = getValidator();
  if (v(def)) return [];
  return formatAjvErrors(v.errors).map((e) => ({ ...e, code: 'E_SCHEMA' }));
}

module.exports = { schemaErrors, formatAjvErrors, SCHEMA_DIR, SCHEMA_PATH, getValidator };
