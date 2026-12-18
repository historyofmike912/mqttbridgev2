'use strict';

/**
 * Compiles a resolved (extends-merged, schema-valid) definition into a
 * CompiledProtocol. This is the only file in lib/protocol that touches
 * lib/template and lib/topic, so contract changes there are absorbed here.
 *
 * Every error is collected (not thrown) as `{path, message, code}` with a
 * dotted definition path, so validateDefinition can report them all.
 */

const { join, codedError } = require('./paths');

// ------------------------------------------------------------------ backends

/** @type {{template: any, topic: any, codecs: any}|null} */
let backends = null;

function getBackends() {
  if (!backends) {
    backends = {
      template: require('../template'),
      topic: require('../topic'),
      codecs: require('../codecs'),
    };
  }
  return backends;
}

/**
 * Replace the template / topic / codecs backends (tests). Pass null to reset.
 * @param {{template?: any, topic?: any, codecs?: any}|null} b
 */
function setBackends(b) {
  if (!b) {
    backends = null;
    return;
  }
  const cur = (() => {
    try {
      return getBackends();
    } catch {
      return { template: null, topic: null, codecs: null };
    }
  })();
  backends = { ...cur, ...b };
}

const GROUP_KEYWORDS = ['device', 'integration', 'point', 'site'];
const EXPR_RE = /^\s*\{\{[\s\S]*\}\}\s*$/;

/**
 * Per-definition compile helpers bound to the definition `functions:` macros
 * and an error sink.
 */
function makeCompiler(def, errors, extraFunctions) {
  const { template, topic } = getBackends();
  const functions = def.functions || undefined;
  const base = extraFunctions ? { functions, extraFunctions } : { functions };

  function record(e, path) {
    const p = e && typeof e.path === 'string' && e.path && e.path !== '<template>' ? e.path : path;
    const msg = e && (e.detail || e.message) ? e.detail || e.message : String(e);
    errors.push({ path: p, message: msg, code: (e && e.code) || 'E_COMPILE' });
    return null;
  }

  return {
    /** Scalar template string (§5.1). Non-strings compile to constants. */
    value(v, path) {
      if (v === undefined) return null;
      try {
        return template.compileValue(v, { ...base, path });
      } catch (e) {
        return record(e, path);
      }
    },
    /** Expression field: exactly one `{{ }}`. */
    expr(v, path) {
      if (v === undefined || v === null) return null;
      if (typeof v !== 'string' || !EXPR_RE.test(v)) {
        errors.push({ path, message: 'must be a single {{ expression }}', code: 'E_TEMPLATE' });
        return null;
      }
      try {
        return template.compileValue(v, { ...base, path, requireExpression: true });
      } catch (e) {
        return record(e, path);
      }
    },
    /** Structured payload template (§5.2). */
    tpl(v, path, extra) {
      if (v === undefined) return null;
      try {
        return template.compileTemplate(v, { ...base, path, ...(extra || {}) });
      } catch (e) {
        return record(e, path);
      }
    },
    /** Inbound topic pattern (§5.5); a list of patterns acts as one, first match wins. */
    pattern(src, path) {
      if (Array.isArray(src)) {
        const parts = src.map((s, i) => this.pattern(s, `${path}[${i}]`)).filter(Boolean);
        if (!parts.length) return null;
        if (parts.length === 1) return parts[0];
        const combine = (list) => (list.some((x) => !x) ? null : topic.combinePatterns(list));
        return {
          source: src,
          needsBinding: parts.some((x) => x.needsBinding),
          pattern: parts.some((x) => x.needsBinding) ? null : combine(parts.map((x) => x.pattern)),
          /** @param {object} ctx */
          async bind(ctx) {
            return combine(await Promise.all(parts.map((x) => x.bind(ctx))));
          },
        };
      }
      if (typeof src !== 'string') return null;
      const exprCount = (src.match(/\{\{[\s\S]*?\}\}/g) || []).length;
      const out = {
        source: src,
        needsBinding: exprCount > 0,
        pattern: null,
        /**
         * Render `{{ }}` segments from {params, integration, conn} and compile.
         * @param {object} ctx
         */
        async bind(ctx) {
          if (!exprCount) return out.pattern || topic.compilePattern(src);
          return topic.compilePatternAsync(src, ctx);
        },
      };
      try {
        if (exprCount) {
          // syntax check with placeholder literals
          topic.compilePattern(src, { literals: new Array(exprCount).fill('x') });
        } else {
          out.pattern = topic.compilePattern(src);
        }
      } catch (e) {
        record(e, path);
      }
      return out;
    },
    /** Publish topic template: compileValue + a static wildcard check. */
    publishTopic(v, path) {
      if (v === undefined) return null;
      if (typeof v === 'string' && !v.includes('{{') && /[+#]/.test(v)) {
        errors.push({ path, message: 'publish topic must not contain + or #', code: 'E_TOPIC' });
        return null;
      }
      return this.value(v, path);
    },
    error(path, message, code = 'E_COMPILE') {
      errors.push({ path, message, code });
    },
  };
}

function asList(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function compileSubscribe(c, list, path) {
  if (list === undefined) return null;
  return asList(list).map((s, i) => {
    const p = Array.isArray(list) ? join(path, i) : path;
    if (typeof s === 'string') return { topic: c.value(s, p), qos: undefined, source: s };
    return { topic: c.value(s.topic, join(p, 'topic')), qos: s.qos, source: s.topic };
  });
}

function compileGroup(c, g, path) {
  if (g === undefined) return undefined;
  if (GROUP_KEYWORDS.includes(g)) return g;
  return c.expr(g, path);
}

function compileProps(c, props, path) {
  if (!props) return null;
  return c.tpl(props, path);
}

/**
 * @param {object} def        resolved definition
 * @param {object} [opts]
 * @param {any} [opts.behaviors]  behavior registry: {name: module} | Map | {get(name)}
 * @param {string} [opts.schemaDir]
 * @param {string} [opts.source]
 * @param {string} [opts.path]
 * @param {object} [opts.extraFunctions]  JS functions from behaviors' functions(); recompile with these at integration start
 * @returns {{compiled: CompiledProtocol|null, errors: Array<{path: string, message: string, code: string}>}}
 */
function compileDefinition(def, opts = {}) {
  /** @type {Array<{path: string, message: string, code: string}>} */
  const errors = [];
  const c = makeCompiler(def, errors, opts.extraFunctions);
  const { codecs: codecLib } = getBackends();

  // ---- functions (macros) are compiled by the template module on first use;
  // force a compile here so body errors surface with their path.
  if (def.functions && getBackends().template.compileMacros) {
    try {
      getBackends().template.compileMacros(def.functions, 'functions');
    } catch (e) {
      errors.push({ path: e.path || 'functions', message: e.detail || e.message, code: e.code || 'E_TEMPLATE' });
    }
  }

  // ---- parameters
  const paramNames = new Set();
  (def.parameters || []).forEach((p, i) => {
    const path = join('parameters', i);
    if (paramNames.has(p.name)) c.error(join(path, 'name'), `duplicate parameter '${p.name}'`);
    paramNames.add(p.name);
    if (p.default !== undefined) {
      const msg = checkParamValue(p, p.default);
      if (msg) c.error(join(path, 'default'), msg);
    }
  });

  // ---- codecs
  const codecs = { ...(def.codecs || {}) };
  const codecKeys = Object.keys(codecs);
  for (const k of codecKeys) {
    try {
      // Options given as {{ }} templates are rendered per integration; validate the rest.
      const spec = Object.fromEntries(Object.entries(codecs[k] || {}).filter(([, v]) => !(typeof v === 'string' && v.includes('{{'))));
      codecLib.create(spec);
    } catch (e) {
      c.error(join('codecs', k), e.message, e.code || 'E_CODEC');
    }
  }
  let defaultCodec = null;
  if (codecKeys.length === 1) defaultCodec = codecKeys[0];
  else if (codecKeys.length === 0) {
    codecs.json = { type: 'json' };
    defaultCodec = 'json';
  }
  const codecFor = (key, path) => {
    if (key === undefined) {
      if (defaultCodec) return defaultCodec;
      c.error(join(path, 'codec'), `codec is required when the definition has ${codecKeys.length} codecs`);
      return null;
    }
    if (!(key in codecs)) {
      c.error(join(path, 'codec'), `unknown codec '${key}' (defined: ${Object.keys(codecs).join(', ') || 'none'})`);
      return null;
    }
    return key;
  };

  // ---- inbound routes
  const compileInbound = (r, path) => {
    const kinds = asList(r.kind);
    if (kinds.some((k) => k === 'data' || k === 'metadata') && !r.point) c.error(path, `kind ${kinds.join('/')} needs a point mapping`);
    if (kinds.includes('write') && !r.write) c.error(path, 'kind write needs a write mapping');
    const p = r.point || null;
    const w = r.write || null;
    const pat = c.pattern(r.topic, join(path, 'topic'));
    return {
      name: r.name,
      def: r,
      codec: codecFor(r.codec, path),
      kinds,
      final: !!r.final,
      topic: r.topic,
      pattern: pat ? pat.pattern : null,
      needsBinding: pat ? pat.needsBinding : false,
      bindPattern: pat ? pat.bind : async () => null,
      subscribe: compileSubscribe(c, r.subscribe, join(path, 'subscribe')),
      qos: r.qos,
      when: c.expr(r.when, join(path, 'when')),
      foreach: r.foreach
        ? {
            path: c.expr(r.foreach.path, join(join(path, 'foreach'), 'path')),
            as: r.foreach.as === undefined ? 'item' : r.foreach.as,
            where: c.expr(r.foreach.where, join(join(path, 'foreach'), 'where')),
          }
        : null,
      point: p
        ? {
            key: c.expr(p.key, join(join(path, 'point'), 'key')),
            name: c.value(p.name, join(join(path, 'point'), 'name')),
            parent: c.value(p.parent, join(join(path, 'point'), 'parent')),
            attrs: c.tpl(p.attrs, join(join(path, 'point'), 'attrs')),
            units: c.value(p.units, join(join(path, 'point'), 'units')),
            writable: c.value(p.writable, join(join(path, 'point'), 'writable')),
            enum: c.tpl(p.enum, join(join(path, 'point'), 'enum')),
            value: c.tpl(p.value, join(join(path, 'point'), 'value')),
            timestamp: c.value(p.timestamp, join(join(path, 'point'), 'timestamp')),
            quality: c.tpl(p.quality, join(join(path, 'point'), 'quality')),
            historical: c.value(p.historical, join(join(path, 'point'), 'historical')),
            layer: c.value(p.layer, join(join(path, 'point'), 'layer')),
            hplDriver: c.value(p.hplDriver, join(join(path, 'point'), 'hplDriver')),
            // literal enum, or one {{ }} expression evaluating to replace|merge
            membership: typeof p.membership === 'string' && p.membership.includes('{{') ? c.expr(p.membership, join(join(path, 'point'), 'membership')) : p.membership || 'merge',
          }
        : null,
      write: w
        ? {
            target: c.value(w.target, join(join(path, 'write'), 'target')),
            device: c.value(w.device, join(join(path, 'write'), 'device')),
            point: c.value(w.point, join(join(path, 'write'), 'point')),
            value: c.tpl(w.value, join(join(path, 'write'), 'value')),
            relinquish: c.value(w.relinquish, join(join(path, 'write'), 'relinquish')),
            priority: c.value(w.priority, join(join(path, 'write'), 'priority')),
            // `lifetime` (ms | ISO expiry | duration); `expiresAt` is an accepted alias
            lifetime: c.tpl(w.lifetime !== undefined ? w.lifetime : w.expiresAt, join(join(path, 'write'), w.lifetime !== undefined ? 'lifetime' : 'expiresAt')),
          }
        : null,
      event: r.event
        ? {
            name: c.value(r.event.name, join(join(path, 'event'), 'name')),
            data: c.tpl(r.event.data, join(join(path, 'event'), 'data')),
          }
        : null,
      capture: c.tpl(r.capture, join(path, 'capture')),
    };
  };

  const compileInboundList = (list, path) => {
    const byName = {};
    const order = [];
    (list || []).forEach((r, i) => {
      const p = join(path, i);
      if (byName[r.name]) {
        c.error(join(p, 'name'), `duplicate route name '${r.name}'`);
        return;
      }
      byName[r.name] = compileInbound(r, p);
      order.push(r.name);
    });
    return { byName, order };
  };

  const roles = {};
  const routeNames = { host: new Set(), edge: new Set() };

  // ---- host
  const host = def.roles && def.roles.host;
  if (host) {
    const base = 'roles.host';
    const inbound = compileInboundList(host.inbound, join(base, 'inbound'));
    inbound.order.forEach((n) => routeNames.host.add(n));
    let writes = null;
    if (host.writes) {
      const w = host.writes;
      const p = join(base, 'writes');
      routeNames.host.add('writes');
      if (!w.document && w.topic === undefined) c.error(p, 'writes needs a topic (or a document to patch)');
      if (w.topic !== undefined && w.payload === undefined) c.error(p, 'writes needs a payload when a topic is given');
      if (w.document && w.patch === undefined) c.error(p, 'writes.document needs a patch');
      writes = {
        name: 'writes',
        def: w,
        group: c.value(w.group, join(p, 'group')),
        when: c.expr(w.when, join(p, 'when')),
        topic: c.publishTopic(w.topic, join(p, 'topic')),
        codec: w.topic !== undefined ? codecFor(w.codec, p) : w.codec || null,
        qos: w.qos,
        retain: w.retain,
        payload: c.tpl(w.payload, join(p, 'payload')),
        properties: compileProps(c, w.properties, join(p, 'properties')),
        document: w.document || null,
        patch: c.tpl(w.patch, join(p, 'patch'), { patch: true }),
        confirm: w.confirm || null,
      };
    }
    const id = host.identity;
    roles.host = {
      def: host,
      behaviors: host.behaviors || {},
      identity: id
        ? {
            layer: c.value(id.layer, join(join(base, 'identity'), 'layer')),
            uuid: id.uuid
              ? {
                  namespace: id.uuid.namespace,
                  algorithm: id.uuid.algorithm || 'md5',
                  key: c.value(id.uuid.key, join(join(join(base, 'identity'), 'uuid'), 'key')),
                }
              : null,
          }
        : null,
      subscribe: compileSubscribe(c, host.subscribe, join(base, 'subscribe')),
      inbound: inbound.byName,
      inboundOrder: inbound.order,
      writes,
    };
  }

  // ---- edge
  const edge = def.roles && def.roles.edge;
  if (edge) {
    const base = 'roles.edge';
    const inbound = compileInboundList(edge.inbound, join(base, 'inbound'));
    const outbound = {};
    const outboundOrder = [];
    (edge.outbound || []).forEach((r, i) => {
      const p = join(join(base, 'outbound'), i);
      if (outbound[r.name]) {
        c.error(join(p, 'name'), `duplicate route name '${r.name}'`);
        return;
      }
      if (inbound.byName[r.name]) c.error(join(p, 'name'), `route name '${r.name}' is also used by an inbound route`);
      outbound[r.name] = {
        name: r.name,
        def: r,
        triggers: asList(r.trigger),
        group: compileGroup(c, r.group, join(p, 'group')),
        when: c.expr(r.when, join(p, 'when')),
        topic: c.publishTopic(r.topic, join(p, 'topic')),
        codec: codecFor(r.codec, p),
        qos: r.qos,
        retain: r.retain,
        payload: c.tpl(r.payload, join(p, 'payload')),
        paging: r.paging || null,
        properties: compileProps(c, r.properties, join(p, 'properties')),
      };
      outboundOrder.push(r.name);
    });
    [...inbound.order, ...outboundOrder].forEach((n) => routeNames.edge.add(n));
    const ex = edge.export || {};
    const ep = join(base, 'export');
    roles.edge = {
      def: edge,
      behaviors: edge.behaviors || {},
      export: {
        def: ex,
        select: typeof ex.select === 'string' ? c.expr(ex.select, join(ep, 'select')) : ex.select || null,
        device: c.value(ex.device, join(ep, 'device')),
        name: c.value(ex.name, join(ep, 'name')),
        group: compileGroup(c, ex.group, join(ep, 'group')) || 'device',
        collisions: ex.collisions || 'withhold',
        pin: ex.pin !== undefined ? !!ex.pin : false,
      },
      subscribe: compileSubscribe(c, edge.subscribe, join(base, 'subscribe')),
      inbound: inbound.byName,
      inboundOrder: inbound.order,
      outbound,
      outboundOrder,
    };
  }

  // ---- write policy
  const wp = def.writePolicy || {};
  const writePolicy = {
    def: wp,
    allow: typeof wp.allow === 'string' ? c.value(wp.allow, 'writePolicy.allow') : null,
    contextName: c.value(wp.contextName, 'writePolicy.contextName'),
    lifetime: typeof wp.lifetime === 'string' && wp.lifetime.includes('{{') ? c.expr(wp.lifetime, 'writePolicy.lifetime') : null,
    priority: typeof wp.priority === 'string' ? c.value(wp.priority, 'writePolicy.priority') : null,
  };

  // ---- behaviors
  if (opts.behaviors) {
    for (const role of ['host', 'edge']) {
      const r = def.roles && def.roles[role];
      if (!r || !r.behaviors) continue;
      for (const [name, options] of Object.entries(r.behaviors)) {
        const p = join(join(join('roles', role), 'behaviors'), name);
        validateBehavior(opts.behaviors, name, role, options, p, errors);
      }
    }
  }

  // ---- validation rules
  let rules = null;
  const allOutbound = new Set([...(roles.edge ? roles.edge.outboundOrder : []), ...(roles.host && roles.host.writes ? ['writes'] : [])]);
  (def.validation || []).forEach((rule, i) => {
    (rule.routes || []).forEach((rn, j) => {
      if (!allOutbound.has(rn)) c.error(join(join(join('validation', i), 'routes'), j), `unknown outbound route '${rn}'`);
    });
  });
  try {
    const { createRules } = require('./rules');
    rules = createRules(def.validation || [], { schemaDir: opts.schemaDir, functions: def.functions, errors, basePath: 'validation' });
  } catch (e) {
    errors.push({ path: e.path || 'validation', message: e.message, code: e.code || 'E_RULE' });
  }

  // ---- fixtures: references only (the engine runs them)
  const fixtureNames = new Set();
  (def.fixtures || []).forEach((f, i) => {
    const p = join('fixtures', i);
    if (fixtureNames.has(f.name)) c.error(join(p, 'name'), `duplicate fixture '${f.name}'`);
    fixtureNames.add(f.name);
    if (!roles[f.role]) {
      c.error(join(p, 'role'), `definition has no ${f.role} role`);
      return;
    }
    if (f.route !== undefined && !routeNames[f.role].has(f.route)) {
      c.error(join(p, 'route'), `unknown ${f.role} route '${f.route}'`);
    }
  });

  if (errors.length) return { compiled: null, errors };
  const compiled = new CompiledProtocol({
    definition: def,
    codecs,
    defaultCodec,
    roles,
    writePolicy,
    rules,
    source: opts.source,
    path: opts.path,
    schemaDir: opts.schemaDir,
  });
  return { compiled, errors };
}

/**
 * The output of compilation. The engine never compiles at message time.
 */
class CompiledProtocol {
  constructor(f) {
    const md = f.definition.metadata || {};
    /** @type {string} */ this.id = md.id;
    /** @type {string} */ this.name = md.name;
    /** @type {string} */ this.version = md.version;
    /** resolved definition (extends applied) */
    this.definition = f.definition;
    /** codec specs by key (includes the implicit `json` codec when none are defined) */
    this.codecs = f.codecs;
    this.defaultCodec = f.defaultCodec;
    this.functions = f.definition.functions || {};
    this.parameters = f.definition.parameters || [];
    this.roles = f.roles;
    this.writePolicy = f.writePolicy;
    /** validation RuleSet (rules.js) */
    this.rules = f.rules;
    this.fixtures = f.definition.fixtures || [];
    this.source = f.source;
    this.path = f.path;
    Object.defineProperty(this, '_schemaDir', { value: f.schemaDir, enumerable: false });
  }

  /**
   * Recompile with behavior `functions()` (known only at integration start).
   * @param {object} extraFunctions
   * @returns {CompiledProtocol}
   */
  withFunctions(extraFunctions) {
    const r = compileDefinition(this.definition, { extraFunctions, schemaDir: this._schemaDir, source: this.source, path: this.path });
    if (!r.compiled) {
      const first = r.errors[0];
      throw codedError('E_COMPILE', `${first.path}: ${first.message}`, { errors: r.errors });
    }
    return r.compiled;
  }

  /** @param {'host'|'edge'} role */
  hasRole(role) {
    return !!this.roles[role];
  }

  /**
   * Look up a compiled route by role and name: inbound, outbound, or `writes`.
   * @param {'host'|'edge'} role
   * @param {string} name
   */
  route(role, name) {
    const r = this.roles[role];
    if (!r) return null;
    if (r.inbound && r.inbound[name]) return r.inbound[name];
    if (r.outbound && r.outbound[name]) return r.outbound[name];
    if (name === 'writes' && r.writes) return r.writes;
    return null;
  }

  /** Parameter defaults applied over `values`; durations become ms. */
  params(values = {}) {
    const out = {};
    for (const p of this.parameters) {
      let v = values[p.name] !== undefined ? values[p.name] : p.default;
      if (p.type === 'duration' && v !== undefined) v = parseDuration(v);
      if (v !== undefined) out[p.name] = v;
    }
    for (const [k, v] of Object.entries(values)) if (!(k in out)) out[k] = v;
    return out;
  }
}

/**
 * `500ms` | `30s` | `5m` | `1h` | `1d` | number of seconds → ms.
 * @param {string|number} v
 * @returns {number}
 */
function parseDuration(v) {
  if (typeof v === 'number') return v * 1000;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(String(v).trim());
  if (!m) throw codedError('E_DURATION', `invalid duration '${v}'`);
  const mult = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]];
  return Number(m[1]) * mult;
}

/** @returns {string|null} error message */
function checkParamValue(p, v) {
  switch (p.type) {
    case 'string':
      if (typeof v !== 'string') return 'default must be a string';
      if (p.pattern && !new RegExp(p.pattern).test(v)) return `default does not match pattern ${p.pattern}`;
      if (p.enum && !p.enum.includes(v)) return 'default is not one of enum';
      return null;
    case 'integer':
    case 'number':
      if (typeof v !== 'number' || (p.type === 'integer' && !Number.isInteger(v))) return `default must be ${p.type === 'integer' ? 'an integer' : 'a number'}`;
      if (p.minimum !== undefined && v < p.minimum) return `default is below minimum ${p.minimum}`;
      if (p.maximum !== undefined && v > p.maximum) return `default is above maximum ${p.maximum}`;
      return null;
    case 'boolean':
      return typeof v === 'boolean' ? null : 'default must be a boolean';
    case 'duration':
      try {
        parseDuration(v);
        return null;
      } catch (e) {
        return e.message;
      }
    case 'enum':
      return p.enum && p.enum.includes(v) ? null : 'default is not one of enum';
    case 'string[]':
      return Array.isArray(v) && v.every((x) => typeof x === 'string') ? null : 'default must be an array of strings';
    default:
      return null;
  }
}

// ------------------------------------------------------------------ behaviors

let behaviorAjv = null;
const behaviorValidators = new WeakMap();

/**
 * Never throws: lib/behaviors' get() throws for unknown or broken modules.
 * @returns {{mod?: any, error?: string}}
 */
function lookupBehavior(registry, name) {
  if (!registry) return {};
  if (registry instanceof Map) return { mod: registry.get(name) };
  if (typeof registry.get === 'function') {
    if (typeof registry.has === 'function' && !registry.has(name)) {
      // has() is false for unknown names and for modules that fail to load: get the reason
      try {
        return { mod: registry.get(name) };
      } catch (e) {
        return { error: e && e.message ? e.message : `unknown behavior '${name}'` };
      }
    }
    try {
      return { mod: registry.get(name) };
    } catch (e) {
      return { error: e && e.message ? e.message : `unknown behavior '${name}'` };
    }
  }
  return { mod: Object.prototype.hasOwnProperty.call(registry, name) ? registry[name] : undefined };
}

/** Drop option values that are {{ }} templates (rendered per integration, see the engine). @param {any} v */
function withoutTemplates(v) {
  if (typeof v === 'string' && v.includes('{{')) return undefined;
  if (Array.isArray(v)) return v.map(withoutTemplates).filter((x) => x !== undefined);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const r = withoutTemplates(x);
      if (r !== undefined) o[k] = r;
    }
    return o;
  }
  return v;
}

function validateBehavior(registry, name, role, options, path, errors) {
  const { mod, error } = lookupBehavior(registry, name);
  if (!mod) {
    if (registry) errors.push({ path, message: error || `unknown behavior '${name}'`, code: 'E_BEHAVIOR' });
    return;
  }
  if (Array.isArray(mod.roles) && !mod.roles.includes(role)) {
    errors.push({ path, message: `behavior '${name}' does not support the ${role} role`, code: 'E_BEHAVIOR' });
  }
  if (!mod.optionsSchema) return;
  let validate = behaviorValidators.get(mod.optionsSchema);
  if (!validate) {
    if (!behaviorAjv) {
      const Ajv2020 = require('ajv/dist/2020');
      behaviorAjv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
      require('ajv-formats')(behaviorAjv);
    }
    try {
      validate = behaviorAjv.compile(mod.optionsSchema);
    } catch (e) {
      errors.push({ path, message: `behavior '${name}' has an invalid optionsSchema: ${e.message}`, code: 'E_BEHAVIOR' });
      return;
    }
    behaviorValidators.set(mod.optionsSchema, validate);
  }
  // template-valued options ({{ params.x }}) are rendered at integration start; validate the rest
  const value = options === true || options === null || options === undefined ? {} : withoutTemplates(options);
  if (!validate(value)) {
    const { formatAjvErrors } = require('./schema');
    for (const e of formatAjvErrors(validate.errors, path)) errors.push({ ...e, code: 'E_BEHAVIOR' });
  }
}

module.exports = { compileDefinition, CompiledProtocol, setBackends, getBackends, parseDuration, checkParamValue, makeCompiler };
