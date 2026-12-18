// JSON Schema -> form field descriptors, plus path helpers, coercion and validation. Pure.
//
// Supported annotations (on any property schema):
//   title, description, default, enum, minimum, maximum, pattern, format
//   x-advanced: true            -> rendered in the "Advanced" section
//   x-provider: id | [ids]      -> only shown for these providers
//   x-secret: true              -> secret field (also inferred from a {secretRef} object schema)
//   x-show-if: {path: value | [values]}   -> only shown when another field has one of the values
//   x-order: number             -> sort hint
//   readOnly: true              -> rendered disabled

/** @typedef {{path: string, key: string, type: string, title: string, description?: string,
 *   advanced: boolean, providers: string[]|null, showIf: object|null, enum?: any[], enumLabels?: string[],
 *   default?: any, minimum?: number, maximum?: number, pattern?: string, required: boolean,
 *   group: string, readOnly: boolean, order: number, locked?: boolean, lockReason?: string, lockValue?: any}} Field */

export function getPath(obj, path) {
  if (!path) return obj;
  let cur = obj;
  for (const k of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

/** Set (or delete when value is undefined) a dotted path, creating objects; prunes empty parents on delete. */
export function setPath(obj, path, value) {
  const keys = path.split('.');
  if (value === undefined) {
    const stack = [];
    let cur = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      if (!cur || typeof cur !== 'object') return obj;
      stack.push([cur, keys[i]]);
      cur = cur[keys[i]];
    }
    if (cur && typeof cur === 'object') delete cur[keys[keys.length - 1]];
    for (let i = stack.length - 1; i >= 0; i--) {
      const [parent, k] = stack[i];
      const child = parent[k];
      if (child && typeof child === 'object' && !Array.isArray(child) && Object.keys(child).length === 0) delete parent[k];
      else break;
    }
    return obj;
  }
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] === null || typeof cur[keys[i]] !== 'object' || Array.isArray(cur[keys[i]])) cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
  return obj;
}

function resolveRef(schema, root) {
  let s = schema;
  let guard = 0;
  while (s && s.$ref && guard++ < 20) {
    const ref = s.$ref;
    if (!ref.startsWith('#/')) return { ...s };
    const target = ref.slice(2).split('/').reduce((o, k) => (o ? o[decodeURIComponent(k.replace(/~1/g, '/').replace(/~0/g, '~'))] : undefined), root);
    const { $ref, ...rest } = s;
    s = { ...(target || {}), ...rest };
  }
  return s || {};
}

/** True when the schema (or one of its alternatives) is an object with a `secretRef` property. */
export function isSecretSchema(s, root) {
  if (!s) return false;
  const r = resolveRef(s, root);
  if (r['x-secret'] === true || r.format === 'secret') return true;
  if (r.properties && r.properties.secretRef) return true;
  for (const alt of [...(r.anyOf || []), ...(r.oneOf || [])]) {
    const a = resolveRef(alt, root);
    if (a.properties && a.properties.secretRef) return true;
  }
  return false;
}

function typeOf(s) {
  let t = s.type;
  if (Array.isArray(t)) t = t.find((x) => x !== 'null') || t[0];
  if (s.enum) return 'enum';
  if (t === 'array') {
    const it = s.items || {};
    if (it.type === 'string' || it.enum) return 'string[]';
    return 'json';
  }
  if (t === 'object') return 'json';
  if (['string', 'integer', 'number', 'boolean'].includes(t)) return t;
  if (s.const !== undefined) return 'const';
  return 'string';
}

function titleCase(key) {
  return key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * Walk an object schema into flat field descriptors (dotted paths). Nested plain objects
 * become groups; secret objects ({secretRef}) become `secret` fields.
 * @param {object} schema
 * @returns {Field[]}
 */
export function fieldsFromSchema(schema, opts = {}) {
  const root = opts.root || schema;
  const out = [];
  const walk = (s, prefix, group, inherited) => {
    const r = resolveRef(s, root);
    const props = r.properties || {};
    const required = new Set(r.required || []);
    let idx = 0;
    for (const [key, raw] of Object.entries(props)) {
      const p = resolveRef(raw, root);
      const path = prefix ? `${prefix}.${key}` : key;
      const providers = p['x-provider'] !== undefined
        ? [].concat(p['x-provider'])
        : inherited.providers;
      const advanced = p['x-advanced'] === true || inherited.advanced;
      const showIf = p['x-show-if'] || inherited.showIf || null;
      const order = p['x-order'] ?? (prefix ? inherited.order + (idx + 1) / 1000 : 10 + idx);
      idx++;
      if (isSecretSchema(p, root)) {
        out.push({
          path, key, type: 'secret', title: p.title || titleCase(key), description: p.description,
          advanced, providers, showIf, required: required.has(key), group, readOnly: !!p.readOnly, order,
        });
        continue;
      }
      const t = typeOf(p);
      if (t === 'json' && p.type === 'object' && p.properties && !p['x-json']) {
        walk(p, path, p.title || titleCase(key), { providers, advanced, showIf, order });
        continue;
      }
      if (t === 'const') continue;
      const f = {
        path, key, type: t, title: p.title || titleCase(key), description: p.description,
        advanced, providers, showIf, required: required.has(key), group,
        readOnly: !!p.readOnly, order,
      };
      if (p.enum) { f.enum = p.enum; if (p['x-enum-labels']) f.enumLabels = p['x-enum-labels']; }
      if (t === 'string[]' && p.items && p.items.enum) f.enum = p.items.enum;
      for (const k of ['default', 'minimum', 'maximum', 'pattern', 'format', 'examples']) if (p[k] !== undefined) f[k] = p[k];
      out.push(f);
    }
  };
  walk(schema, opts.prefix || '', opts.group || 'General', { providers: null, advanced: false, showIf: null, order: 0 });
  return out;
}

/** Filter fields for a provider and the current values (x-provider, x-show-if). */
export function visibleFields(fields, values, provider) {
  return fields.filter((f) => {
    if (f.providers && provider && !f.providers.includes(provider)) return false;
    if (f.providers && !provider) return false;
    if (f.showIf) {
      for (const [p, want] of Object.entries(f.showIf)) {
        const v = getPath(values, p);
        const wants = [].concat(want);
        if (!wants.includes(v)) return false;
      }
    }
    return true;
  });
}

/** Annotate fields with locks [{field, value, reason}]. Returns new field objects. */
export function applyLocks(fields, locks) {
  const byPath = new Map((locks || []).map((l) => [l.field, l]));
  return fields.map((f) => {
    const l = byPath.get(f.path);
    return l ? { ...f, locked: true, lockReason: l.reason, lockValue: l.value } : f;
  });
}

/** Write each lock's value into the object (locked fields are authoritative). */
export function enforceLocks(obj, locks) {
  for (const l of locks || []) {
    if (l.value !== undefined) setPath(obj, l.field, l.value);
  }
  return obj;
}

/**
 * Convert raw input (string from an <input>, boolean from a checkbox) to the field's JSON type.
 * Empty input returns undefined (the key is removed).
 * @returns {{value?: any, error?: string}}
 */
export function coerceInput(field, raw) {
  if (field.type === 'boolean') return { value: !!raw };
  if (raw === null || raw === undefined) return { value: undefined };
  const s = typeof raw === 'string' ? raw : String(raw);
  if (s.trim() === '') return { value: undefined };
  switch (field.type) {
    case 'integer': {
      if (!/^-?\d+$/.test(s.trim())) return { error: 'must be a whole number' };
      return { value: parseInt(s, 10) };
    }
    case 'number': {
      const n = Number(s);
      if (!Number.isFinite(n)) return { error: 'must be a number' };
      return { value: n };
    }
    case 'enum': {
      const hit = (field.enum || []).find((e) => String(e) === s);
      return hit === undefined ? { error: 'not an allowed value' } : { value: hit };
    }
    case 'string[]':
      return { value: s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean) };
    case 'json':
      try { return { value: JSON.parse(s) }; } catch (e) { return { error: 'invalid JSON: ' + e.message }; }
    default:
      return { value: s };
  }
}

/** Display string for a value in an input. */
export function formatInput(field, v) {
  if (v === undefined || v === null) return '';
  if (field.type === 'string[]') return Array.isArray(v) ? v.join(', ') : String(v);
  if (field.type === 'json') return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  return String(v);
}

/** Validate one value against its field. Returns an error message or null. */
export function validateValue(field, v) {
  if (v === undefined || v === null || v === '') {
    return field.required ? 'required' : null;
  }
  if (field.type === 'secret') return null;
  if ((field.type === 'integer' || field.type === 'number') && typeof v === 'number') {
    if (field.minimum !== undefined && v < field.minimum) return `must be ≥ ${field.minimum}`;
    if (field.maximum !== undefined && v > field.maximum) return `must be ≤ ${field.maximum}`;
  }
  if (field.type === 'integer' && !Number.isInteger(v)) return 'must be a whole number';
  if (field.type === 'enum' && field.enum && !field.enum.some((e) => e === v)) return 'not an allowed value';
  if (field.pattern && typeof v === 'string') {
    try { if (!new RegExp(field.pattern).test(v)) return `must match ${field.pattern}`; } catch { /* bad pattern: ignore */ }
  }
  if (field.type === 'duration' && typeof v === 'string' && !/^(\d+(\.\d+)?(ms|s|m|h|d))+$|^\d+(\.\d+)?$/.test(v.trim())) {
    return 'duration like 30s, 5m, 1h';
  }
  return null;
}

/**
 * Validate an object against visible fields.
 * A secret field counts as set when it holds a {secretRef} (or a pending upload in `pendingSecrets`).
 * @returns {{path: string, message: string}[]}
 */
export function validateObject(fields, obj, pendingSecrets = {}) {
  const errors = [];
  for (const f of fields) {
    let v = getPath(obj, f.path);
    if (f.type === 'secret' && pendingSecrets[f.path] !== undefined) v = pendingSecrets[f.path] === null ? undefined : 'pending';
    const e = validateValue(f, v);
    if (e) errors.push({ path: f.path, message: `${f.title}: ${e}` });
  }
  return errors;
}

/** Fill missing values from field defaults (does not overwrite). */
export function applyDefaults(fields, obj) {
  for (const f of fields) {
    if (f.default !== undefined && getPath(obj, f.path) === undefined) setPath(obj, f.path, structuredClone(f.default));
  }
  return obj;
}

/**
 * Protocol `parameters` (format §2) -> field descriptors (paths are parameter names).
 * @param {object[]} parameters
 * @param {string} [role] host | edge; parameters with `roles` not including it are dropped
 */
export function fieldsFromParameters(parameters, role) {
  return (parameters || [])
    .filter((p) => !role || !p.roles || p.roles.includes(role))
    .map((p, i) => {
      let type = p.type || 'string';
      if (type === 'enum' || p.enum) type = 'enum';
      const f = {
        path: p.name, key: p.name, type, title: p.label || titleCase(p.name), description: p.description,
        advanced: !!p.advanced, providers: null, showIf: null, required: !!p.required, group: 'Parameters',
        readOnly: false, order: i,
      };
      for (const k of ['default', 'minimum', 'maximum', 'pattern', 'enum']) if (p[k] !== undefined) f[k] = p[k];
      return f;
    });
}

/** Group fields by `group` keeping first-seen order; split into basic and advanced. */
export function groupFields(fields) {
  const basic = new Map();
  const advanced = new Map();
  for (const f of [...fields].sort((a, b) => a.order - b.order)) {
    const m = f.advanced ? advanced : basic;
    if (!m.has(f.group)) m.set(f.group, []);
    m.get(f.group).push(f);
  }
  return { basic: [...basic.entries()], advanced: [...advanced.entries()] };
}
