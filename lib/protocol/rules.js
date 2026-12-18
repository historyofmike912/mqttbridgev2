'use strict';

/**
 * Validation rules (docs/protocol-format.md §10).
 *
 *   const rules = createRules(def.validation, {schemaDir});
 *   await rules.check(payload, ctx) -> [{rule, path, message, severity}]
 *   rules.checkSync(payload, ctx)   -> same, skipping `expr` rules (they are async)
 *   rules.reset()                   -> forget cross-message `unique` state
 *
 * ctx (all optional):
 *   route    outbound route name; rules with `routes:` only apply to those
 *   device   device id (unique scope `device`), default ctx.group.device
 *   group    {key, device}
 *   topic    publish topic
 *   bytes    encoded payload size (max_bytes); default: size of the JSON text
 *   owner    message identity for cross-message `unique`; see below
 *   vars     render context for `expr` rules (params, points, group, …)
 *
 * `unique` across messages: each message has an owner (ctx.owner, else the
 * device / group key for scope `integration`, else route+topic for scope
 * `device`). A value is a duplicate when it appears twice in one message or
 * is already held by a different owner. An owner's values are replaced on
 * each check, so republishing the same message never trips the rule.
 */

const fs = require('fs');
const path = require('path');
const { query } = require('./jsonpath');
const { join, codedError } = require('./paths');

const DEFAULT_SCHEMA_DIR = path.resolve(__dirname, '..', '..', 'protocols', 'schema');

// ------------------------------------------------------------------ json_schema

/** ajv instances keyed by `${dir}\0${draft}` */
const ajvByDir = new Map();
/** compiled validators keyed by absolute schema path + fragment */
const validatorCache = new Map();

function draftOf(schema) {
  const s = (schema && schema.$schema) || '';
  if (/2020-12/.test(s)) return '2020';
  if (/2019-09/.test(s)) return '2019';
  // draft-04/06/07 (and unspecified) share one draft-07 instance; the
  // keywords UDMI uses are compatible, and $schema is dropped for 04/06.
  return '07';
}

function newAjv(draft) {
  let Ajv;
  if (draft === '2020') Ajv = require('ajv/dist/2020');
  else if (draft === '2019') Ajv = require('ajv/dist/2019');
  else Ajv = require('ajv');
  const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: true, logger: false });
  require('ajv-formats')(ajv);
  return ajv;
}

/**
 * One ajv per (directory, draft). Every same-draft .json file in the directory
 * is registered under the key `file:<basename>`, which makes both UDMI-style
 * `"$ref": "file:common.json#/..."` and plain relative `"common.json"` refs resolve.
 */
function ajvFor(dir, draft) {
  const key = `${dir}\u0000${draft}`;
  let ajv = ajvByDir.get(key);
  if (ajv) return ajv;
  ajv = newAjv(draft);
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let s;
    try {
      s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      continue;
    }
    if (draftOf(s) !== draft) continue;
    const copy = { ...s };
    delete copy.$id; // address every file by its file: key
    if (draft === '07' && copy.$schema && !/draft-07/.test(copy.$schema)) delete copy.$schema;
    ajv.addSchema(copy, `file:${f}`);
  }
  ajvByDir.set(key, ajv);
  return ajv;
}

/**
 * Resolve and compile a schema reference relative to the schema dir.
 * @param {string} ref  e.g. `udmi/1.5.2/events_pointset.json` or `x.json#/$defs/y`
 * @param {string} [schemaDir]
 */
function schemaValidator(ref, schemaDir = DEFAULT_SCHEMA_DIR) {
  const [rel, frag] = ref.split('#');
  const abs = path.resolve(schemaDir, rel);
  if (!abs.startsWith(path.resolve(schemaDir) + path.sep)) {
    throw codedError('E_RULE', `schema path '${ref}' escapes ${schemaDir}`);
  }
  const cacheKey = `${abs}#${frag || ''}`;
  if (validatorCache.has(cacheKey)) return validatorCache.get(cacheKey);
  if (!fs.existsSync(abs)) throw codedError('E_RULE', `schema '${ref}' not found under protocols/schema/`);
  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    throw codedError('E_RULE', `schema '${ref}' is not valid JSON: ${e.message}`);
  }
  const ajv = ajvFor(path.dirname(abs), draftOf(schema));
  const id = `file:${path.basename(abs)}${frag ? `#${frag}` : ''}`;
  let v;
  try {
    v = ajv.getSchema(id);
  } catch (e) {
    throw codedError('E_RULE', `schema '${ref}' failed to compile: ${e.message}`);
  }
  if (!v) throw codedError('E_RULE', `schema '${ref}' could not be resolved`);
  validatorCache.set(cacheKey, v);
  return v;
}

function pointerToJsonPath(base, pointer) {
  if (!pointer) return base;
  return pointer
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((acc, seg) => {
      if (/^\d+$/.test(seg)) return `${acc}[${seg}]`;
      return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(seg) ? `${acc}.${seg}` : `${acc}[${JSON.stringify(seg)}]`;
    }, base);
}

// ------------------------------------------------------------------ helpers

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

function checkTimestamp(v, format, digits) {
  if (format === 'epoch_ms' || format === 'epoch_s') {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return 'must be a non-negative number';
    if (format === 'epoch_ms') {
      if (!Number.isInteger(v)) return 'must be an integer number of milliseconds';
      if (v < 1e11) return 'looks like seconds, expected epoch milliseconds';
    } else if (v >= 1e11) return 'looks like milliseconds, expected epoch seconds';
    return null;
  }
  if (typeof v !== 'string') return 'must be an ISO-8601 string';
  const m = ISO_RE.exec(v);
  if (!m) return format === 'iso_utc' ? 'must be ISO-8601 UTC (YYYY-MM-DDTHH:MM:SS[.fff]Z)' : 'must be ISO-8601 (YYYY-MM-DDTHH:MM:SS[.fff]±HH:MM)';
  if (format === 'iso_utc' && m[8] !== 'Z') return 'must be in UTC (end with Z)';
  if (Number.isNaN(Date.parse(v))) return 'is not a valid date';
  if (digits !== undefined) {
    const allowed = Array.isArray(digits) ? digits : [digits];
    const n = m[7] ? m[7].length : 0;
    if (!allowed.includes(n)) return `must have ${allowed.join(' or ')} fractional-second digits (has ${n})`;
  }
  return null;
}

function payloadSize(payload, ctx) {
  if (ctx && typeof ctx.bytes === 'number') return ctx.bytes;
  if (Buffer.isBuffer(payload)) return payload.length;
  if (typeof payload === 'string') return Buffer.byteLength(payload, 'utf8');
  if (payload && typeof payload.base64 === 'string' && Object.keys(payload).length === 1) {
    return Buffer.from(payload.base64, 'base64').length;
  }
  return Buffer.byteLength(JSON.stringify(payload === undefined ? null : payload), 'utf8');
}

function valueKey(v) {
  return typeof v === 'string' ? `s:${v}` : `j:${JSON.stringify(v)}`;
}

function show(v) {
  const s = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v);
  return s && s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

/** Expand matches to object keys when `target: keys`. */
function targets(matches, target) {
  if (target !== 'keys') return matches;
  const out = [];
  for (const m of matches) {
    if (m.value && typeof m.value === 'object' && !Array.isArray(m.value)) {
      for (const k of Object.keys(m.value)) {
        const p = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `${m.path}.${k}` : `${m.path}[${JSON.stringify(k)}]`;
        out.push({ path: p, value: k });
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ rules

/**
 * @param {Array<object>} specs  the definition `validation:` list
 * @param {object} [opts]
 * @param {string} [opts.schemaDir]   default protocols/schema
 * @param {object} [opts.functions]   definition macros (for expr rules)
 * @param {Array} [opts.errors]       collect compile errors here instead of throwing
 * @param {string} [opts.basePath]    definition path of the list (default `validation`)
 */
function createRules(specs = [], opts = {}) {
  const basePath = opts.basePath || 'validation';
  const schemaDir = opts.schemaDir || DEFAULT_SCHEMA_DIR;
  const compileErrors = [];
  const fail = (p, message, code = 'E_RULE') => {
    const e = { path: p, message, code };
    if (opts.errors) opts.errors.push(e);
    else compileErrors.push(e);
  };

  /** cross-message unique state: scopeKey -> {values: Map<valueKey, owner>, owners: Map<owner, Set<valueKey>>} */
  const uniqueState = new Map();

  const rules = specs.map((spec, i) => {
    const p = join(basePath, i);
    const r = { spec, index: i, label: spec.name || spec.rule, severity: spec.severity || 'error' };
    try {
      if (spec.path) query(null, spec.path); // parse check
    } catch (e) {
      fail(join(p, 'path'), e.message, 'E_JSONPATH');
    }
    if (spec.rule === 'json_schema') {
      try {
        r.validate = schemaValidator(spec.schema, schemaDir);
      } catch (e) {
        fail(join(p, 'schema'), e.message);
      }
    } else if (spec.rule === 'expr') {
      try {
        const { getBackends } = require('./compile');
        const T = getBackends().template;
        r.compiled = T.compileValue(spec.expr, { functions: opts.functions, path: join(p, 'expr'), requireExpression: true });
      } catch (e) {
        fail(e.path || join(p, 'expr'), e.detail || e.message, e.code || 'E_TEMPLATE');
      }
    } else if (spec.rule === 'unique') {
      r.scope = spec.scope || 'message';
    } else if (
      !['forbidden_chars', 'numeric', 'enum', 'timestamp', 'max_bytes'].includes(spec.rule)
    ) {
      fail(join(p, 'rule'), `unknown rule '${spec.rule}'`);
    }
    return r;
  });

  if (!opts.errors && compileErrors.length) {
    const e = codedError('E_RULE', compileErrors.map((x) => `${x.path}: ${x.message}`).join('; '), { errors: compileErrors });
    throw e;
  }

  function applies(r, ctx) {
    if (!r.spec.routes || !ctx || ctx.route === undefined) return true;
    return r.spec.routes.includes(ctx.route);
  }

  function issue(r, p, message) {
    return { rule: r.label, path: p, message: r.spec.message ? `${r.spec.message} (${message})` : message, severity: r.severity };
  }

  function runSync(r, payload, ctx, out) {
    const spec = r.spec;
    const matches = spec.path ? query(payload, spec.path) : [{ path: '$', value: payload }];
    if (spec.required && spec.path && matches.length === 0 && spec.rule !== 'max_bytes') {
      out.push(issue(r, spec.path, 'no value at this path'));
      return;
    }
    switch (spec.rule) {
      case 'json_schema': {
        if (!r.validate) return;
        for (const m of matches) {
          if (!r.validate(m.value)) {
            for (const e of r.validate.errors || []) {
              let msg = e.message || e.keyword;
              if (e.keyword === 'additionalProperties') msg = `unknown property '${e.params.additionalProperty}'`;
              if (e.keyword === 'required') msg = `missing required property '${e.params.missingProperty}'`;
              if (e.keyword === 'enum') msg = `must be one of ${e.params.allowedValues.map(show).join(', ')}`;
              out.push(issue(r, pointerToJsonPath(m.path, e.instancePath), msg));
            }
          }
        }
        return;
      }
      case 'forbidden_chars': {
        const chars = [...spec.chars];
        for (const m of targets(matches, spec.target)) {
          if (m.value === null || m.value === undefined || typeof m.value === 'object') continue;
          const s = String(m.value);
          const bad = [...new Set(chars.filter((ch) => s.includes(ch)))];
          if (bad.length) out.push(issue(r, m.path, `${show(s)} contains forbidden ${bad.map((c) => JSON.stringify(c)).join(', ')}`));
        }
        return;
      }
      case 'unique': {
        const vals = targets(matches, spec.target);
        const local = new Map();
        for (const m of vals) {
          const k = valueKey(m.value);
          if (local.has(k)) out.push(issue(r, m.path, `duplicate value ${show(m.value)} (also at ${local.get(k)})`));
          else local.set(k, m.path);
        }
        if (r.scope === 'message') return;
        const device = (ctx && (ctx.device ?? (ctx.group && ctx.group.device))) ?? '';
        const scopeKey = r.scope === 'device' ? `${r.index}\u0000d:${device}` : `${r.index}\u0000i`;
        const owner =
          (ctx && ctx.owner) ??
          (r.scope === 'integration'
            ? (ctx && ((ctx.group && ctx.group.key) ?? ctx.device ?? ctx.topic)) ?? ''
            : `${(ctx && ctx.route) ?? ''}\u0000${(ctx && ctx.topic) ?? ''}`);
        let st = uniqueState.get(scopeKey);
        if (!st) uniqueState.set(scopeKey, (st = { values: new Map(), owners: new Map() }));
        // drop this owner's previous values
        for (const k of st.owners.get(owner) || []) if (st.values.get(k) === owner) st.values.delete(k);
        const mine = new Set();
        for (const m of vals) {
          const k = valueKey(m.value);
          const holder = st.values.get(k);
          if (holder !== undefined && holder !== owner) {
            out.push(issue(r, m.path, `value ${show(m.value)} is already used by ${holder || 'another message'} (scope ${r.scope})`));
            continue;
          }
          st.values.set(k, owner);
          mine.add(k);
        }
        st.owners.set(owner, mine);
        return;
      }
      case 'numeric':
        for (const m of matches) {
          if (typeof m.value !== 'number' || !Number.isFinite(m.value)) out.push(issue(r, m.path, `${show(m.value)} is not a finite number`));
        }
        return;
      case 'enum': {
        const allowed = new Set(spec.values.map(valueKey));
        for (const m of matches) {
          if (!allowed.has(valueKey(m.value))) out.push(issue(r, m.path, `${show(m.value)} is not one of ${spec.values.map(show).join(', ')}`));
        }
        return;
      }
      case 'timestamp':
        for (const m of matches) {
          const msg = checkTimestamp(m.value, spec.format, spec.digits);
          if (msg) out.push(issue(r, m.path, `${show(m.value)} ${msg}`));
        }
        return;
      case 'max_bytes': {
        const size = payloadSize(payload, ctx);
        if (size > spec.value) out.push(issue(r, '$', `payload is ${size} bytes; the limit is ${spec.value}`));
        return;
      }
      default:
    }
  }

  async function runExpr(r, payload, ctx, out) {
    if (!r.compiled) return;
    const vars = { ...((ctx && ctx.vars) || {}), payload, route: ctx && ctx.route };
    let ok;
    try {
      ok = await r.compiled.evaluate(vars);
    } catch (e) {
      out.push(issue(r, '$', `expression failed: ${e.detail || e.message}`));
      return;
    }
    const truthy = Array.isArray(ok) ? ok.length > 0 : !!ok;
    if (!truthy) out.push({ rule: r.label, path: '$', message: r.spec.message || 'expression rule failed', severity: r.severity });
  }

  return {
    rules,
    errors: compileErrors,
    /**
     * Run every rule. Async because `expr` rules evaluate JSONata.
     * @param {*} payload  rendered payload tree
     * @param {object} [ctx]
     * @returns {Promise<Array<{rule: string, path: string, message: string, severity: string}>>}
     */
    async check(payload, ctx = {}) {
      const out = [];
      for (const r of rules) {
        if (!applies(r, ctx)) continue;
        if (r.spec.rule === 'expr') await runExpr(r, payload, ctx, out);
        else runSync(r, payload, ctx, out);
      }
      return out;
    },
    /** Same as check() but skips `expr` rules. */
    checkSync(payload, ctx = {}) {
      const out = [];
      for (const r of rules) if (applies(r, ctx) && r.spec.rule !== 'expr') runSync(r, payload, ctx, out);
      return out;
    },
    /** Forget cross-message `unique` state. */
    reset() {
      uniqueState.clear();
    },
  };
}

module.exports = { createRules, schemaValidator, checkTimestamp, DEFAULT_SCHEMA_DIR };
