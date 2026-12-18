'use strict';

/**
 * Template engine (docs/protocol-format.md §5, docs/internals.md §1).
 *
 *   compileValue('{{ a + 1 }}')               -> Compiled   (§5.1 interpolation)
 *   compileTemplate(json, {path, functions})  -> Compiled   (§5.2 directives)
 *   await compiled.evaluate(context)          -> value (undefined = omitted)
 *   registerFunctions({name: fn})             global library (§5.4)
 *   await render(template, context, opts)     compile (cached) + evaluate
 *
 * Every context key is bound twice: as a field of the JSONata input document
 * (`{{ params.x }}`) and as a JSONata variable (`{{ $params.x }}`).
 */

const jsonata = require('jsonata');
const { builtins } = require('./functions');

/** Sentinel produced by `"$delete"` in document-patch mode (`{patch: true}`). */
const DELETE = Symbol.for('nf-mqtt-bridge.template.delete');
const OMIT_LITERAL = '$omit';
const DELETE_LITERAL = '$delete';

const DIRECTIVES = new Set(['$each', '$as', '$value', '$index', '$eachMap', '$key', '$if', '$merge', '$expr']);

// ------------------------------------------------------------------ errors

/**
 * @param {string} path
 * @param {string|undefined} expr
 * @param {string} message
 * @param {Error} [cause]
 * @returns {import('../types').CodedError}
 */
function templateError(path, expr, message, cause) {
  const where = path || '<template>';
  const e = /** @type {any} */ (new Error(`${where}: ${message}${expr !== undefined ? ` (in {{ ${expr} }})` : ''}`));
  e.code = 'E_TEMPLATE';
  e.path = where;
  e.expr = expr;
  e.detail = message;
  if (cause) e.cause = cause;
  return e;
}

function joinPath(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return base ? `${base}.${key}` : key;
  return `${base}[${JSON.stringify(key)}]`;
}

// ------------------------------------------------------------------ function library

/** @type {Object<string, Function>} */
const globalFunctions = {};

/**
 * Add functions to the global library (callable as `$name(...)`).
 * Values are JS functions or `{implementation}` objects. Later registrations
 * replace earlier ones; already-compiled templates see the change.
 * @param {Object<string, import('../types').TemplateFunction>} map
 */
function registerFunctions(map) {
  for (const [name, f] of Object.entries(map || {})) {
    const fn = typeof f === 'function' ? f : f && typeof f.implementation === 'function' ? f.implementation : null;
    if (!fn) throw new Error(`registerFunctions: ${name} is not a function`);
    globalFunctions[name.replace(/^\$/, '')] = fn;
  }
}

registerFunctions(builtins);

// ------------------------------------------------------------------ interpolation parsing

/**
 * Split a string into literal and `{{ expr }}` parts. Braces and quotes
 * inside the expression are respected, so `{{ {"a": {"b": 1}} }}` works.
 * @param {string} s
 * @param {string} path
 * @returns {{parts: Array<{lit: string}|{expr: string}>, single: boolean}}
 */
function parseInterpolation(s, path) {
  const parts = [];
  let i = 0;
  while (i < s.length) {
    const start = s.indexOf('{{', i);
    if (start < 0) { parts.push({ lit: s.slice(i) }); break; }
    if (start > i) parts.push({ lit: s.slice(i, start) });
    let j = start + 2;
    let depth = 0;
    let end = -1;
    while (j < s.length) {
      const c = s[j];
      if (c === '"' || c === "'" || c === '`') {
        j++;
        while (j < s.length && s[j] !== c) j += (s[j] === '\\' && c !== '`') ? 2 : 1;
        j++;
        continue;
      }
      if (c === '/' && s[j + 1] === '*') {
        const close = s.indexOf('*/', j + 2);
        j = close < 0 ? s.length : close + 2;
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') {
        if (depth === 0 && s[j + 1] === '}') { end = j; break; }
        depth--;
      }
      j++;
    }
    if (end < 0) throw templateError(path, undefined, `unterminated "{{" in ${JSON.stringify(s)}`);
    const expr = s.slice(start + 2, end).trim();
    if (!expr) throw templateError(path, '', 'empty {{ }} expression');
    parts.push({ expr });
    i = end + 2;
  }
  const exprParts = parts.filter((p) => 'expr' in p);
  const single = exprParts.length === 1 && parts.every((p) => 'expr' in p || /^\s*$/.test(p.lit));
  return { parts, single };
}

// ------------------------------------------------------------------ expression compile/eval

function compileJsonata(expr, path) {
  try {
    return jsonata(expr);
  } catch (err) {
    const pos = err.position != null ? ` at position ${err.position}` : '';
    throw templateError(path, expr, `JSONata syntax error${pos}: ${err.message}`, err);
  }
}

function normalizeResult(v) {
  if (Array.isArray(v) && /** @type {any} */ (v).sequence) return Array.from(v);
  return v;
}

/**
 * A render scope: the context object plus its JSONata bindings.
 * @typedef {{ctx: object, bindings: object, macros: Object<string, MacroCompiled>|null, extra: object|null}} Scope
 */

/** @typedef {{params: string[], expr: any, body: string}} MacroCompiled */

function makeScope(ctx, macros, extra) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const bindings = Object.assign({}, c, globalFunctions, extra || null);
  const scope = { ctx: c, bindings, macros, extra };
  if (macros) {
    for (const [name, m] of Object.entries(macros)) bindings[name] = macroImpl(name, m, scope);
  }
  return scope;
}

function childScope(scope, vars) {
  const ctx = Object.assign({}, scope.ctx, vars);
  return makeScope(ctx, scope.macros, scope.extra);
}

function macroImpl(name, m, scope) {
  return async (...args) => {
    const vars = {};
    m.params.forEach((p, i) => { vars[p] = args[i]; });
    const input = Object.assign({}, scope.ctx, vars);
    const bindings = Object.assign({}, scope.bindings, vars);
    try {
      return normalizeResult(await m.expr.evaluate(input, bindings));
    } catch (err) {
      if (err && err.code === 'E_TEMPLATE') throw err;
      throw templateError(`functions.${name}`, deliberate(err) ? undefined : m.body, err && err.message ? err.message : String(err), err);
    }
  };
}

async function evalExpr(compiled, src, scope, path) {
  try {
    return normalizeResult(await compiled.evaluate(scope.ctx, scope.bindings));
  } catch (err) {
    if (err && err.code === 'E_TEMPLATE') throw err;
    throw templateError(path, deliberate(err) ? undefined : src, err && err.message ? err.message : String(err), err);
  }
}

/**
 * An error the template raised itself with JSONata's $error(message): the message says what is
 * wrong, so the expression is not appended to it.
 * @param {any} err
 */
function deliberate(err) {
  return !!err && err.code === 'D3137';
}

function stringify(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (typeof v === 'function') return '';
  return JSON.stringify(v);
}

function truthy(v) {
  if (Array.isArray(v)) return v.length > 0;
  return Boolean(v);
}

// ------------------------------------------------------------------ node compilation

/**
 * Internal node: `run(scope)` resolves to the rendered value, or undefined to omit.
 * @typedef {{run: (scope: Scope) => Promise<any>, constant: boolean, exprs: string[]}} Node
 */

function constNode(v) {
  return { run: async () => v, constant: true, exprs: [] };
}

/**
 * Compile a string per §5.1.
 * @param {string} s
 * @param {string} path
 * @param {{patch?: boolean, directives?: boolean, requireExpression?: boolean}} o
 * @returns {Node}
 */
function compileString(s, path, o) {
  if (o.directives) {
    if (s === OMIT_LITERAL) return { run: async () => undefined, constant: true, exprs: [] };
    if (s === DELETE_LITERAL) return { run: async () => (o.patch ? DELETE : undefined), constant: true, exprs: [] };
  }
  if (!s.includes('{{')) {
    if (o.requireExpression) throw templateError(path, undefined, `expected a {{ expression }}, got ${JSON.stringify(s)} (raw JSONata is not accepted)`);
    return constNode(s);
  }
  const { parts, single } = parseInterpolation(s, path);
  if (o.requireExpression && !single) throw templateError(path, undefined, `expected exactly one {{ expression }}, got ${JSON.stringify(s)}`);
  const mapSpecial = (v) => {
    if (!o.directives || typeof v !== 'string') return v;
    if (v === OMIT_LITERAL) return undefined;
    if (v === DELETE_LITERAL) return o.patch ? DELETE : undefined;
    return v;
  };
  if (single) {
    const src = /** @type {{expr: string}} */ (parts.find((p) => 'expr' in p)).expr;
    const c = compileJsonata(src, path);
    return { run: async (scope) => mapSpecial(await evalExpr(c, src, scope, path)), constant: false, exprs: [src] };
  }
  const compiled = parts.map((p) => ('expr' in p ? { src: p.expr, c: compileJsonata(p.expr, path) } : { lit: p.lit }));
  return {
    run: async (scope) => {
      const out = await Promise.all(compiled.map((p) => ('lit' in p ? p.lit : evalExpr(p.c, p.src, scope, path).then(stringify))));
      return out.join('');
    },
    constant: false,
    exprs: compiled.filter((p) => p.src).map((p) => p.src),
  };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
}

function asItems(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function deepMerge(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return b;
  const out = Object.assign({}, a);
  for (const [k, v] of Object.entries(b)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out;
}

function exprsOf(nodes) {
  return nodes.flatMap((n) => (n ? n.exprs : []));
}

function compileAsName(obj, path) {
  if (obj.$as === undefined) return 'item';
  if (typeof obj.$as !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(obj.$as)) {
    throw templateError(joinPath(path, '$as'), undefined, '$as must be an identifier');
  }
  return obj.$as;
}

function compileIf(obj, path, o) {
  if (obj.$if === undefined) return null;
  if (typeof obj.$if === 'boolean') return constNode(obj.$if);
  if (typeof obj.$if !== 'string') throw templateError(joinPath(path, '$if'), undefined, '$if must be a {{ expression }}');
  return compileString(obj.$if, joinPath(path, '$if'), { ...o, directives: false, requireExpression: true });
}

/** Rest of an object minus `$`-keys, as an element template. */
function restOf(obj) {
  const rest = {};
  for (const [k, v] of Object.entries(obj)) if (!k.startsWith('$')) rest[k] = v;
  return rest;
}

/**
 * `$each` element inside an array: returns a node whose result is an array
 * of elements to splice in.
 */
function compileEach(obj, path, o) {
  const as = compileAsName(obj, path);
  if (typeof obj.$each !== 'string') throw templateError(joinPath(path, '$each'), undefined, '$each must be a {{ expression }}');
  const listNode = compileString(obj.$each, joinPath(path, '$each'), { ...o, directives: false, requireExpression: true });
  const ifNode = compileIf(obj, path, o);
  for (const k of Object.keys(obj)) {
    if (k.startsWith('$') && DIRECTIVES.has(k) && !['$each', '$as', '$value', '$if'].includes(k)) {
      throw templateError(joinPath(path, k), undefined, `${k} is not allowed with $each`);
    }
  }
  const elemTpl = obj.$value !== undefined ? obj.$value : restOf(obj);
  const elemNode = compileNode(elemTpl, obj.$value !== undefined ? joinPath(path, '$value') : path, o);
  return {
    run: async (scope) => {
      const items = asItems(await listNode.run(scope));
      const out = await Promise.all(items.map(async (item, index) => {
        const s = childScope(scope, { [as]: item, index });
        if (ifNode && !truthy(await ifNode.run(s))) return undefined;
        return elemNode.run(s);
      }));
      return out.filter((v) => v !== undefined);
    },
    constant: false,
    exprs: exprsOf([listNode, ifNode, elemNode]),
    each: true,
  };
}

function compileEachMap(obj, path, o) {
  const as = compileAsName(obj, path);
  if (typeof obj.$eachMap !== 'string') throw templateError(joinPath(path, '$eachMap'), undefined, '$eachMap must be a {{ expression }}');
  const listNode = compileString(obj.$eachMap, joinPath(path, '$eachMap'), { ...o, directives: false, requireExpression: true });
  const ifNode = compileIf(obj, path, o);
  for (const k of Object.keys(obj)) {
    if (k.startsWith('$') && DIRECTIVES.has(k) && !['$eachMap', '$as', '$key', '$value', '$if'].includes(k)) {
      throw templateError(joinPath(path, k), undefined, `${k} is not allowed with $eachMap`);
    }
  }
  const rest = restOf(obj);
  if (obj.$value !== undefined && Object.keys(rest).length) {
    throw templateError(path, undefined, `$eachMap with $value cannot also have keys: ${Object.keys(rest).join(', ')}`);
  }
  let keyNode = null;
  if (obj.$key !== undefined) {
    if (typeof obj.$key !== 'string') throw templateError(joinPath(path, '$key'), undefined, '$key must be a string template');
    keyNode = compileString(obj.$key, joinPath(path, '$key'), { ...o, directives: true });
  }
  const valueNode = compileNode(obj.$value !== undefined ? obj.$value : rest, obj.$value !== undefined ? joinPath(path, '$value') : path, o);
  return {
    run: async (scope) => {
      const src = await listNode.run(scope);
      let entries;
      let fromObject = false;
      if (isPlainObject(src)) {
        fromObject = true;
        entries = Object.entries(src).map(([key, value]) => ({ key, value }));
      } else {
        entries = asItems(src);
      }
      if (!fromObject && !keyNode) throw templateError(path, undefined, '$eachMap over an array needs $key');
      const rendered = await Promise.all(entries.map(async (item, index) => {
        const s = childScope(scope, { [as]: item, index });
        if (ifNode && !truthy(await ifNode.run(s))) return null;
        const key = keyNode ? await keyNode.run(s) : item.key;
        if (key === undefined || key === null) return null;
        const value = await valueNode.run(s);
        if (value === undefined) return null;
        return [stringify(key), value];
      }));
      const out = {};
      for (const kv of rendered) if (kv) out[kv[0]] = kv[1];
      return out;
    },
    constant: false,
    exprs: exprsOf([listNode, ifNode, keyNode, valueNode]),
  };
}

function compileObject(obj, path, o) {
  if ('$each' in obj) {
    throw templateError(joinPath(path, '$each'), undefined, '$each is only allowed on an object inside an array');
  }
  if ('$expr' in obj) {
    const extra = Object.keys(obj).filter((k) => k !== '$expr' && k !== '$if');
    if (extra.length) throw templateError(path, undefined, `$expr cannot be combined with ${extra.join(', ')}`);
    if (typeof obj.$expr !== 'string') throw templateError(joinPath(path, '$expr'), undefined, '$expr must be a JSONata string');
    const src = obj.$expr;
    const c = compileJsonata(src, joinPath(path, '$expr'));
    const ifNode = compileIf(obj, path, o);
    return {
      run: async (scope) => {
        if (ifNode && !truthy(await ifNode.run(scope))) return undefined;
        const v = await evalExpr(c, src, scope, joinPath(path, '$expr'));
        return v === OMIT_LITERAL ? undefined : v;
      },
      constant: false,
      exprs: [src, ...exprsOf([ifNode])],
    };
  }
  if ('$eachMap' in obj) return compileEachMap(obj, path, o);

  const ifNode = compileIf(obj, path, o);
  let mergeNodes = null;
  if ('$merge' in obj) {
    if (!Array.isArray(obj.$merge)) throw templateError(joinPath(path, '$merge'), undefined, '$merge must be an array of templates');
    mergeNodes = obj.$merge.map((part, i) => compileNode(part, joinPath(joinPath(path, '$merge'), i), o));
  }
  const entries = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === '$if' || k === '$merge') continue;
    if (DIRECTIVES.has(k)) throw templateError(joinPath(path, k), undefined, `${k} is not valid here`);
    const p = joinPath(path, k);
    const keyNode = k.includes('{{') ? compileString(k, p, { ...o, directives: true }) : null;
    entries.push({ k, keyNode, node: compileNode(v, p, o) });
  }
  return {
    run: async (scope) => {
      if (ifNode && !truthy(await ifNode.run(scope))) return undefined;
      const rendered = await Promise.all(entries.map(async (e) => {
        const key = e.keyNode ? await e.keyNode.run(scope) : e.k;
        if (key === undefined || key === null || key === '') return null;
        const value = await e.node.run(scope);
        if (value === undefined) return null;
        return [stringify(key), value];
      }));
      let out = {};
      if (mergeNodes) {
        const parts = await Promise.all(mergeNodes.map((n) => n.run(scope)));
        for (const part of parts) if (part !== undefined) out = deepMerge(out, part);
        if (!isPlainObject(out)) {
          if (entries.length) throw templateError(joinPath(path, '$merge'), undefined, '$merge produced a non-object but the template has other keys');
          return out;
        }
      }
      const own = {};
      for (const kv of rendered) if (kv) own[kv[0]] = kv[1];
      return mergeNodes ? deepMerge(out, own) : own;
    },
    constant: false,
    exprs: exprsOf([ifNode, ...(mergeNodes || []), ...entries.flatMap((e) => [e.keyNode, e.node])]),
  };
}

function compileArray(arr, path, o) {
  const nodes = arr.map((el, i) => {
    const p = joinPath(path, i);
    if (isPlainObject(el) && '$each' in el) return compileEach(el, p, o);
    return compileNode(el, p, o);
  });
  return {
    run: async (scope) => {
      const parts = await Promise.all(nodes.map((n) => n.run(scope)));
      const out = [];
      parts.forEach((v, i) => {
        if (/** @type {any} */ (nodes[i]).each) out.push(...v);
        else if (v !== undefined) out.push(v);
      });
      return out;
    },
    constant: false,
    exprs: exprsOf(nodes),
  };
}

/** @returns {Node} */
function compileNode(v, path, o) {
  if (typeof v === 'string') return compileString(v, path, { ...o, directives: true });
  if (Array.isArray(v)) return compileArray(v, path, o);
  if (isPlainObject(v)) return compileObject(v, path, o);
  return constNode(v);
}

// ------------------------------------------------------------------ macros

const macroCache = new WeakMap();

/**
 * Compile definition-level `functions:` macros (§5.4).
 * @param {Object<string, import('../types').MacroDef|string>|undefined} defs
 * @param {string} [basePath='functions']
 * @returns {Object<string, MacroCompiled>|null}
 */
function compileMacros(defs, basePath = 'functions') {
  if (!defs || typeof defs !== 'object') return null;
  if (macroCache.has(defs)) return macroCache.get(defs);
  const out = {};
  for (const [name, def] of Object.entries(defs)) {
    const p = joinPath(basePath, name);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw templateError(p, undefined, 'function name must be an identifier');
    const d = typeof def === 'string' ? { params: [], body: def } : def;
    if (!d || typeof d.body !== 'string') throw templateError(joinPath(p, 'body'), undefined, 'function body must be a JSONata string');
    const params = d.params || [];
    if (!Array.isArray(params) || params.some((x) => typeof x !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(x))) {
      throw templateError(joinPath(p, 'params'), undefined, 'params must be a list of identifiers');
    }
    out[name] = { params, body: d.body, expr: compileJsonata(d.body, joinPath(p, 'body')) };
  }
  macroCache.set(defs, out);
  return out;
}

// ------------------------------------------------------------------ public API

function finish(node, source, path, macros, extra) {
  return {
    source,
    path,
    constant: node.constant,
    expressions: node.exprs,
    /**
     * @param {import('../types').TemplateContext} context
     * @returns {Promise<any>}
     */
    evaluate: (context) => node.run(makeScope(context, macros, extra)),
  };
}

/**
 * Compile a single value per §5.1. Strings are interpolated; other values
 * are constants. Directives ($omit, $each, ...) are not interpreted.
 * @param {any} value
 * @param {import('../types').CompileOptions & {requireExpression?: boolean}} [opts]
 *   requireExpression: the value must be exactly one `{{ }}` (expression fields)
 * @returns {import('../types').Compiled}
 */
function compileValue(value, opts = {}) {
  const path = opts.path || '';
  const macros = compileMacros(opts.functions);
  const node = typeof value === 'string'
    ? compileString(value, path, { patch: false, directives: false, requireExpression: !!opts.requireExpression })
    : constNode(value);
  return finish(node, value, path, macros, opts.extraFunctions);
}

/**
 * Compile a payload template per §5.2.
 * @param {any} template
 * @param {import('../types').CompileOptions} [opts]
 * @returns {import('../types').Compiled}
 */
function compileTemplate(template, opts = {}) {
  const path = opts.path || '';
  const macros = compileMacros(opts.functions);
  const node = compileNode(template, path, { patch: !!opts.patch });
  return finish(node, template, path, macros, opts.extraFunctions);
}

const renderCacheObj = new WeakMap();
const renderCacheStr = new Map();

/**
 * Compile (cached by template identity when no options are given) and evaluate.
 * @param {any} template
 * @param {import('../types').TemplateContext} context
 * @param {import('../types').CompileOptions} [opts]
 */
async function render(template, context, opts) {
  let c;
  if (!opts && template !== null && typeof template === 'object') {
    c = renderCacheObj.get(template);
    if (!c) { c = compileTemplate(template); renderCacheObj.set(template, c); }
  } else if (!opts && typeof template === 'string') {
    c = renderCacheStr.get(template);
    if (!c) {
      c = compileTemplate(template);
      if (renderCacheStr.size > 1000) renderCacheStr.clear();
      renderCacheStr.set(template, c);
    }
  } else {
    c = compileTemplate(template, opts);
  }
  return c.evaluate(context);
}

/** @param {any} v */
const isDelete = (v) => v === DELETE;

module.exports = {
  compileValue,
  compileTemplate,
  registerFunctions,
  render,
  DELETE,
  isDelete,
  parseInterpolation,
  templateError,
  compileMacros,
  functions: globalFunctions,
};
