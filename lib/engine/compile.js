'use strict';
/**
 * Compiles the role of a (merged) protocol definition into the structures the router and
 * exporter use at message time. Everything is compiled once per integration start, so no
 * template is compiled on the message path.
 *
 * The engine compiles from the *definition* rather than relying on CompiledProtocol internals,
 * because integration `overrides` change the definition and must be recompiled anyway.
 */
const { codedError, isPlainObject } = require('./util');

const TOPIC_EXPR_RE = /\{\{[\s\S]*?\}\}/g;

/**
 * Pick the definition object out of whatever the registry returns.
 * @param {any} compiled
 */
function definitionOf(compiled) {
  if (!compiled) throw codedError('E_PROTOCOL', 'no protocol');
  for (const k of ['definition', 'resolved', 'def', 'raw', 'source']) {
    const d = compiled[k];
    if (d && typeof d === 'object' && (d.roles || d.apiVersion)) return d;
  }
  if (compiled.apiVersion) return compiled;
  throw codedError('E_PROTOCOL', 'cannot find the definition inside the compiled protocol (expected .definition)');
}

/** @param {any} v @returns {string[]} */
function asList(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v.map(String) : [String(v)];
}

/**
 * @param {object} opts
 * @param {any} opts.definition  merged definition
 * @param {'host'|'edge'} opts.role
 * @param {any} opts.deps
 * @param {Record<string, any>} opts.baseCtx  {params, integration, conn}
 * @param {Record<string, any>} [opts.functions] extra JS functions from behaviors
 */
async function compileRole({ definition, role, deps, baseCtx, functions }) {
  const roleDef = definition.roles && definition.roles[role];
  if (!roleDef) throw codedError('E_PROTOCOL', `protocol ${definition.metadata && definition.metadata.id} has no ${role} role`);
  const T = deps.template;
  const fnOpts = definition.functions || {};
  const extraFunctions = functions || {};
  const value = (v, p, extra) => {
    try {
      return T.compileValue(v, Object.assign({ functions: fnOpts, extraFunctions, path: p }, extra || {}));
    } catch (e) {
      if (!/** @type {any} */ (e).path) /** @type {any} */ (e).path = p;
      throw e;
    }
  };
  const tpl = (v, p, extra) => {
    try {
      return T.compileTemplate(v, Object.assign({ functions: fnOpts, extraFunctions, path: p }, extra || {}));
    } catch (e) {
      if (!/** @type {any} */ (e).path) /** @type {any} */ (e).path = p;
      throw e;
    }
  };
  const opt = (v, p) => (v === undefined ? null : value(v, p));
  // Expression-only fields (format §5.1): when, foreach.path/where, key, select.
  const expr = (v, p) => (v === undefined ? null : value(v, p, { requireExpression: true }));
  const base = `roles.${role}`;

  // ---- codecs
  const codecDefs = definition.codecs || {};
  const codecNames = Object.keys(codecDefs);
  /** @type {Map<string, any>} */
  const codecs = new Map();
  // Codec options may be {{ }} templates over {params, integration, conn} (e.g. compression).
  for (const name of codecNames) {
    const spec = {};
    for (const [k, v] of Object.entries(codecDefs[name] || {})) {
      spec[k] = typeof v === 'string' && v.includes('{{') ? await value(v, `codecs.${name}.${k}`).evaluate(baseCtx) : v;
    }
    codecs.set(name, deps.codecs.create(spec));
  }
  const codecFor = (name, p) => {
    if (name) {
      const c = codecs.get(name);
      if (!c) throw codedError('E_COMPILE', `unknown codec ${name}`, { path: p });
      return { name, codec: c };
    }
    if (codecNames.length === 1) return { name: codecNames[0], codec: codecs.get(codecNames[0]) };
    if (codecNames.length === 0) {
      if (!codecs.has('json')) codecs.set('json', deps.codecs.create({ type: 'json' }));
      return { name: 'json', codec: codecs.get('json') };
    }
    throw codedError('E_COMPILE', 'route has no codec and the definition has several', { path: p });
  };

  // ---- topic literal rendering
  const renderLiterals = async (str, p) => {
    const parts = String(str).match(TOPIC_EXPR_RE);
    if (!parts) return String(str);
    let out = String(str);
    for (const part of parts) {
      const v = await value(part, p).evaluate(baseCtx);
      out = out.replace(part, v === undefined || v === null ? '' : String(v));
    }
    return out;
  };

  // ---- inbound
  const inbound = [];
  const routes = roleDef.inbound || [];
  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    const p = `${base}.inbound[${i}]`;
    const kinds = asList(r.kind || 'data');
    // `topic` is one pattern or a list of them (first match wins), e.g. one per topic depth when
    // empty middle levels are dropped from the published topic.
    const sources = r.topic === undefined ? [] : Array.isArray(r.topic) ? r.topic : [r.topic];
    const compiledPatterns = [];
    /** @type {string[]} */
    const rendered = [];
    for (let j = 0; j < sources.length; j++) {
      const tp = Array.isArray(r.topic) ? `${p}.topic[${j}]` : `${p}.topic`;
      try {
        const one = await renderLiterals(sources[j], tp);
        rendered.push(one);
        compiledPatterns.push(deps.topic.compilePattern(one));
      } catch (e) {
        if (!/** @type {any} */ (e).path) /** @type {any} */ (e).path = tp;
        throw e;
      }
    }
    let pattern = null;
    if (compiledPatterns.length === 1) pattern = compiledPatterns[0];
    else if (compiledPatterns.length > 1) pattern = deps.topic.combinePatterns(compiledPatterns);
    const subscribe = [];
    if (r.subscribe !== undefined) {
      for (const s of Array.isArray(r.subscribe) ? r.subscribe : [r.subscribe]) {
        const obj = typeof s === 'string' ? { topic: s } : s;
        subscribe.push({ filter: await renderLiterals(obj.topic || obj.filter, `${p}.subscribe`), qos: obj.qos === undefined ? r.qos : obj.qos });
      }
    } else if (pattern) {
      for (const filter of pattern.filters || [pattern.filter]) subscribe.push({ filter, qos: r.qos });
    }
    const fe = r.foreach;
    let foreach = null;
    if (fe) {
      foreach = {
        path: expr(fe.path, `${p}.foreach.path`),
        as: fe.as === undefined ? 'item' : fe.as,
        where: expr(fe.where, `${p}.foreach.where`),
      };
      if (Array.isArray(foreach.as) && foreach.as.length !== 2) throw codedError('E_COMPILE', 'foreach.as must be a name or [key, value]', { path: `${p}.foreach.as` });
    }
    let point = null;
    if (r.point) {
      const pm = r.point;
      point = {
        key: expr(pm.key, `${p}.point.key`),
        name: opt(pm.name, `${p}.point.name`),
        parent: opt(pm.parent, `${p}.point.parent`),
        attrs: pm.attrs === undefined ? null : tpl(pm.attrs, `${p}.point.attrs`),
        units: opt(pm.units, `${p}.point.units`),
        writable: opt(pm.writable, `${p}.point.writable`),
        enum: pm.enum === undefined ? null : tpl(pm.enum, `${p}.point.enum`),
        value: pm.value === undefined ? null : tpl(pm.value, `${p}.point.value`),
        timestamp: opt(pm.timestamp, `${p}.point.timestamp`),
        quality: pm.quality === undefined ? null : tpl(pm.quality, `${p}.point.quality`),
        historical: opt(pm.historical, `${p}.point.historical`),
        // literal replace|merge, or one {{ }} expression
        membership: pm.membership === undefined ? null : (typeof pm.membership === 'string' && pm.membership.includes('{{') ? expr(pm.membership, `${p}.point.membership`) : value(pm.membership, `${p}.point.membership`)),
        hasValue: pm.value !== undefined,
      };
    }
    let write = null;
    if (r.write) {
      const w = r.write;
      write = {
        target: opt(w.target, `${p}.write.target`),
        device: opt(w.device, `${p}.write.device`),
        point: opt(w.point, `${p}.write.point`),
        value: w.value === undefined ? null : tpl(w.value, `${p}.write.value`),
        relinquish: opt(w.relinquish, `${p}.write.relinquish`),
        priority: opt(w.priority, `${p}.write.priority`),
        // `lifetime` (ms | ISO expiry | duration); `expiresAt` is an accepted alias
        lifetime: (w.lifetime ?? w.expiresAt) === undefined ? null : tpl(w.lifetime ?? w.expiresAt, `${p}.write.${w.lifetime !== undefined ? 'lifetime' : 'expiresAt'}`),
      };
    }
    let event = null;
    if (r.event) {
      event = { name: value(r.event.name, `${p}.event.name`), data: r.event.data === undefined ? null : tpl(r.event.data, `${p}.event.data`) };
    }
    const capture = r.capture ? tpl(r.capture, `${p}.capture`) : null;
    inbound.push({
      index: i,
      name: r.name || `inbound${i}`,
      def: r,
      kind: r.kind || 'data',
      kinds,
      fullDocument: r.fullDocument === undefined ? undefined : !!r.fullDocument,
      pattern,
      topic: !rendered.length ? null : Array.isArray(r.topic) ? rendered : rendered[0],
      subscribe,
      codec: codecFor(r.codec, `${p}.codec`),
      when: expr(r.when, `${p}.when`),
      final: !!r.final,
      foreach,
      point,
      write,
      event,
      capture,
    });
  }

  // ---- outbound
  const outbound = [];
  const outs = roleDef.outbound || [];
  for (let i = 0; i < outs.length; i++) {
    const r = outs[i];
    const p = `${base}.outbound[${i}]`;
    outbound.push({
      index: i,
      name: r.name || `outbound${i}`,
      def: r,
      triggers: asList(r.trigger || ['interval']),
      group: r.group === undefined ? null : r.group,
      groupExpr: typeof r.group === 'string' && r.group.includes('{{') ? value(r.group, `${p}.group`) : null,
      when: expr(r.when, `${p}.when`),
      topic: value(r.topic, `${p}.topic`),
      codec: codecFor(r.codec, `${p}.codec`),
      qos: r.qos,
      retain: r.retain,
      payload: r.payload === undefined ? null : tpl(r.payload, `${p}.payload`),
      paging: r.paging || null,
      properties: r.properties ? tpl(r.properties, `${p}.properties`) : null,
    });
  }

  // ---- host writes (OutboundWrite)
  let writes = null;
  if (roleDef.writes) {
    const w = roleDef.writes;
    const p = `${base}.writes`;
    writes = {
      def: w,
      name: 'writes',
      group: opt(w.group, `${p}.group`),
      topic: opt(w.topic, `${p}.topic`),
      codec: w.topic !== undefined || w.payload !== undefined ? codecFor(w.codec, `${p}.codec`) : null,
      qos: w.qos,
      retain: w.retain,
      payload: w.payload === undefined ? null : tpl(w.payload, `${p}.payload`),
      document: w.document || null,
      patch: w.patch === undefined ? null : tpl(w.patch, `${p}.patch`, { patch: true }),
      confirm: w.confirm || { mode: 'none' },
    };
  }

  // ---- export
  let exp = null;
  if (roleDef.export || role === 'edge') {
    const e = roleDef.export || {};
    const p = `${base}.export`;
    exp = {
      def: e,
      select: e.select === undefined ? null : (typeof e.select === 'string' ? expr(e.select, `${p}.select`) : tpl(e.select, `${p}.select`)),
      device: opt(e.device, `${p}.device`),
      name: opt(e.name, `${p}.name`),
      group: e.group || 'device',
      groupExpr: typeof e.group === 'string' && e.group.includes('{{') ? value(e.group, `${p}.group`) : null,
      collisions: e.collisions || 'withhold',
      pin: !!e.pin,
    };
  }

  // ---- identity
  let identity = null;
  if (roleDef.identity) {
    const id = roleDef.identity;
    const p = `${base}.identity`;
    const layer = id.layer === undefined ? null : await value(id.layer, `${p}.layer`).evaluate(baseCtx);
    identity = {
      layer: layer === undefined || layer === null ? null : String(layer),
      uuid: id.uuid
        ? {
          namespace: id.uuid.namespace,
          key: opt(id.uuid.key, `${p}.uuid.key`),
          algorithm: id.uuid.algorithm === 'sha1' ? 'sha1' : 'md5',
        }
        : null,
    };
  }

  // ---- explicit role-level subscriptions
  const roleSubs = [];
  for (const s of roleDef.subscribe || []) {
    const obj = typeof s === 'string' ? { topic: s } : s;
    roleSubs.push({ filter: await renderLiterals(obj.topic || obj.filter, `${base}.subscribe`), qos: obj.qos });
  }

  return {
    definition,
    role,
    roleDef,
    codecs,
    codecFor: (name) => codecFor(name, `${base}`),
    inbound,
    outbound,
    writes,
    export: exp,
    identity,
    roleSubscribe: roleSubs,
    validation: Array.isArray(definition.validation) ? definition.validation : [],
    writePolicy: isPlainObject(definition.writePolicy) ? definition.writePolicy : {},
    compileValue: value,
    compileTemplate: tpl,
  };
}

/**
 * Subscriptions for a compiled role: explicit role `subscribe:` list when present, otherwise
 * the union of route filters. Deduped (identical and covered filters).
 * @param {any} compiled
 * @param {any} deps
 * @returns {{filter: string, qos: number}[]}
 */
const WRITE_KINDS = ['write', 'config', 'command'];

/** True for inbound routes a readOnly integration must not run (writes/commands into NF). @param {any} r */
function isWriteRoute(r) {
  return r.kinds.some((k) => WRITE_KINDS.includes(k));
}

/**
 * @param {any} compiled @param {any} deps
 * @param {{readOnly?: boolean}} [opts] readOnly: only routes that are not write/config/command
 *   (the role's explicit `subscribe` list is kept for host, replaced by route filters for edge)
 */
function subscriptionsFor(compiled, deps, opts = {}) {
  /** @type {Map<string, number>} */
  const byFilter = new Map();
  const add = (f, q) => {
    if (!f) return;
    const qos = typeof q === 'number' ? q : 0;
    byFilter.set(f, Math.max(byFilter.get(f) ?? 0, qos));
  };
  const routes = opts.readOnly ? compiled.inbound.filter((r) => !isWriteRoute(r)) : compiled.inbound;
  const useRoleList = compiled.roleSubscribe.length && !(opts.readOnly && compiled.role === 'edge');
  if (useRoleList) for (const s of compiled.roleSubscribe) add(s.filter, s.qos);
  else for (const r of routes) for (const s of r.subscribe) add(s.filter, s.qos);
  const filters = [...byFilter.keys()];
  let kept = filters;
  try {
    kept = deps.topic.dedupeFilters ? deps.topic.dedupeFilters(filters) : filters;
  } catch {
    kept = filters;
  }
  // When a broader filter swallowed narrower ones, keep the highest qos among them.
  return kept.map((f) => {
    let qos = byFilter.get(f) ?? 0;
    for (const [g, q] of byFilter) if (g !== f && filterCovers(f, g)) qos = Math.max(qos, q);
    return { filter: f, qos };
  });
}

/**
 * True if MQTT filter `a` covers filter `b`.
 * @param {string} a @param {string} b
 */
function filterCovers(a, b) {
  const as = a.split('/');
  const bs = b.split('/');
  for (let i = 0; i < as.length; i++) {
    if (as[i] === '#') return true;
    if (i >= bs.length) return false;
    if (as[i] === '+') {
      if (bs[i] === '#') return false;
      continue;
    }
    if (as[i] !== bs[i]) return false;
  }
  return as.length === bs.length;
}

/**
 * Check format §3 connection constraints against a connection profile (and resolved options).
 * @param {any} constraints  definition.connection
 * @param {any} profile      connection profile JSON
 * @param {any} [compiled]   compiled role, to check per-route qos/retain
 * @param {any} [provider]   resolved.constraints from lib/connection
 * @returns {string[]} violations
 */
function checkConstraints(constraints, profile, compiled, provider) {
  const out = [];
  if (!constraints || !profile) return out;
  // Provider constraints from lib/connection resolveConnection(): {maxQos, retain, protocolVersions, …}
  if (provider) {
    if (provider.maxQos !== undefined && constraints.minQos !== undefined && constraints.minQos > provider.maxQos) {
      out.push(`protocol needs qos >= ${constraints.minQos} but the provider allows at most ${provider.maxQos}`);
    }
    if (Array.isArray(provider.protocolVersions) && Array.isArray(constraints.protocolVersions) && constraints.protocolVersions.length) {
      const want = constraints.protocolVersions.map((v) => (String(v) === '4' ? '3.1.1' : String(v)));
      if (!provider.protocolVersions.map(String).some((v) => want.includes(v))) out.push(`provider supports MQTT ${provider.protocolVersions.join('/')} but the protocol requires ${want.join(' or ')}`);
    }
    if (compiled && provider.maxQos !== undefined) {
      for (const r of compiled.outbound) if (r.qos !== undefined && r.qos > provider.maxQos) out.push(`route ${r.name}: qos ${r.qos} exceeds the provider maximum ${provider.maxQos}`);
    }
  }
  const pv = profile.protocolVersion !== undefined ? String(profile.protocolVersion) : '3.1.1';
  const normPv = pv === '4' ? '3.1.1' : pv === '5.0' ? '5' : pv;
  if (Array.isArray(constraints.protocolVersions) && constraints.protocolVersions.length) {
    const allowed = constraints.protocolVersions.map((v) => (String(v) === '4' ? '3.1.1' : String(v)));
    if (!allowed.includes(normPv)) out.push(`MQTT ${normPv} is not allowed (protocol requires ${allowed.join(' or ')})`);
  }
  if (Array.isArray(constraints.providers) && constraints.providers.length) {
    const prov = profile.provider || 'generic';
    if (!constraints.providers.includes(prov)) out.push(`provider ${prov} is not supported (allowed: ${constraints.providers.join(', ')})`);
  }
  const qosList = [];
  if (profile.publish && profile.publish.qos !== undefined) qosList.push(['connection default', profile.publish.qos]);
  if (compiled) {
    for (const r of compiled.outbound) if (r.qos !== undefined) qosList.push([`route ${r.name}`, r.qos]);
    for (const r of compiled.inbound) for (const s of r.subscribe) if (s.qos !== undefined) qosList.push([`route ${r.name}`, s.qos]);
  }
  for (const [where, q] of qosList) {
    if (constraints.minQos !== undefined && q < constraints.minQos) out.push(`${where}: qos ${q} is below the protocol minimum ${constraints.minQos}`);
    if (constraints.maxQos !== undefined && q > constraints.maxQos) out.push(`${where}: qos ${q} is above the protocol maximum ${constraints.maxQos}`);
  }
  if (constraints.retain === 'forbidden') {
    if (profile.publish && profile.publish.retain) out.push('connection default retain=true but the protocol forbids retain');
    if (compiled) for (const r of compiled.outbound) if (r.retain === true) out.push(`route ${r.name}: retain is forbidden by the protocol`);
  }
  return out;
}

module.exports = { compileRole, subscriptionsFor, isWriteRoute, checkConstraints, definitionOf, filterCovers, asList };
