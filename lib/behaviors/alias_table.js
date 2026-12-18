'use strict';
/**
 * alias_table — Sparkplug B metric aliases (docs/behaviors.md#alias_table).
 *
 * Host role: learns `alias → metric name` from NBIRTH/DBIRTH and fills in the
 * name of alias-only metrics in NDATA/DDATA (in place, on `ctx.msg`, before the
 * route's foreach runs). Aliases are unique per edge node (spec), so the table
 * is scoped per node; `scope: device` reproduces the NF legacy per-device
 * tables. An NBIRTH replaces the node's table. A data metric whose alias is not
 * known keeps `name: null` (routes filter it out) and emits
 * `sparkplug.unknown` {reason: 'alias'} once per message, which
 * birth_certificates turns into a rate-limited rebirth request.
 *
 * Edge role: assigns a stable alias to each exported point (by uuid) the first
 * time it appears in a birth route (`routes`, default `dbirth`), persisted so
 * aliases survive restarts. Templates read it with `$spAlias(p)`. Inbound
 * NCMD/DCMD metrics that carry only an alias get `m.uuid` (the point) so a
 * write route can target `{{ $coalesce(m.uuid, m.name) }}`.
 *
 * Store (key `alias_table`, or `storeKey`):
 *   host: {"<group>/<node>[/<device>]": {"<alias>": "<metric name>"}}
 *   edge: {"<group>/<node>": {"<point uuid>": <alias>}}
 */

const { helpers } = require('./sequence');

const { topicInfo, isSparkplugMsg, resolveOptions, logOf, roleOf } = helpers;

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    scope: { enum: ['node', 'device'], default: 'node', description: 'Host: alias uniqueness scope. `device` = NF legacy.' },
    captures: { type: 'object', additionalProperties: { type: 'string' }, description: 'Topic capture names: {group, type, node, device}.' },
    birthTypes: { type: 'array', items: { type: 'string' }, default: ['NBIRTH', 'DBIRTH'], description: 'Host: messages that define aliases.' },
    dataTypes: { type: 'array', items: { type: 'string' }, default: ['NDATA', 'DDATA'], description: 'Host: messages whose alias-only metrics are resolved.' },
    unknownEvent: { type: 'string', default: 'sparkplug.unknown' },
    routes: { type: 'array', items: { type: 'string' }, default: ['dbirth'], description: 'Edge: outbound routes whose points get aliases.' },
    commandTypes: { type: 'array', items: { type: 'string' }, default: ['NCMD', 'DCMD'], description: 'Edge: inbound messages whose aliases resolve to point uuids.' },
    start: { type: 'integer', minimum: 0, default: 1, description: 'Edge: first alias assigned.' },
    edgeScope: { type: 'string', description: 'Edge: table key, default "{{ params.group_id & \'/\' & params.node_id }}".' },
    storeKey: { type: 'string', default: 'alias_table' },
    persist: { type: 'boolean', default: true },
  },
};

/**
 * @param {any} options @param {any} api
 */
async function create(options = {}, api = {}) {
  const raw = Object.assign({ edgeScope: "{{ params.group_id & '/' & params.node_id }}" }, options);
  const opts = await resolveOptions(raw, api);
  const log = logOf(api);
  const role = roleOf(api);
  const store = api.store || null;
  const storeKey = opts.storeKey || 'alias_table';
  const persist = opts.persist !== false && !!store;
  const scope = opts.scope === 'device' ? 'device' : 'node';
  const birthTypes = new Set((opts.birthTypes || ['NBIRTH', 'DBIRTH']).map((s) => String(s).toUpperCase()));
  const dataTypes = new Set((opts.dataTypes || ['NDATA', 'DDATA']).map((s) => String(s).toUpperCase()));
  const commandTypes = new Set((opts.commandTypes || ['NCMD', 'DCMD']).map((s) => String(s).toUpperCase()));
  const unknownEvent = opts.unknownEvent || 'sparkplug.unknown';
  const routes = new Set(opts.routes || ['dbirth']);
  const start = Number.isInteger(opts.start) ? opts.start : 1;
  const edgeScope = String(opts.edgeScope || 'edge');
  const emit = (name, data) => { if (typeof api.emit === 'function') api.emit(name, data); };

  /** @type {Record<string, Record<string, any>>} */
  let tables = {};
  let loaded = false;
  const counters = { learned: 0, resolved: 0, unknown: 0, conflicts: 0, assigned: 0 };
  // edge
  /** @type {Map<string, number>} uuid → alias */
  const byUuid = new Map();
  /** @type {Map<number, string>} alias → uuid */
  const byAlias = new Map();
  let nextAlias = start;

  async function load() {
    if (loaded) return;
    loaded = true;
    const saved = store ? await store.get(storeKey) : null;
    tables = saved && typeof saved === 'object' ? saved : {};
    if (role === 'edge') {
      const t = tables[edgeScope] || {};
      for (const [u, a] of Object.entries(t)) {
        const n = Number(a);
        if (!Number.isInteger(n)) continue;
        byUuid.set(u, n);
        byAlias.set(n, u);
        if (n >= nextAlias) nextAlias = n + 1;
      }
    }
  }

  let saveQueued = false;
  function save() {
    if (!persist || saveQueued) return;
    saveQueued = true;
    Promise.resolve().then(() => {
      saveQueued = false;
      return store.set(storeKey, tables);
    }).catch((e) => log.warn('alias_table: save failed', { error: e.message }));
  }

  /** @param {string} key */
  function tableOf(key) {
    if (!tables[key] || typeof tables[key] !== 'object') tables[key] = {};
    return tables[key];
  }

  // ---------------------------------------------------------------- host

  /** @param {any} ctx */
  function hostInbound(ctx) {
    if (!isSparkplugMsg(ctx)) return;
    const info = topicInfo(ctx, opts.captures);
    if (!info) return;
    const key = scope === 'device' ? info.deviceKey : info.nodeKey;
    if (birthTypes.has(info.type)) {
      if (ctx.msg.__aliasLearned) return;
      Object.defineProperty(ctx.msg, '__aliasLearned', { value: true, enumerable: false });
      if (info.type === 'NBIRTH') {
        // a node birth redefines every alias of the node (and its devices)
        for (const k of Object.keys(tables)) if (k === info.nodeKey || k.startsWith(`${info.nodeKey}/`)) delete tables[k];
      }
      const table = tableOf(key);
      const inBirth = new Map();
      let changed = false;
      for (const m of ctx.msg.metrics) {
        if (!m || m.alias === null || m.alias === undefined || !m.name) continue;
        const a = String(m.alias);
        if (inBirth.has(a) && inBirth.get(a) !== m.name) {
          counters.conflicts++;
          log.warn('sparkplug: alias reused within a birth', { topic: ctx.topic, alias: a, names: [inBirth.get(a), m.name] });
        }
        inBirth.set(a, m.name);
        if (table[a] !== m.name) {
          table[a] = m.name;
          changed = true;
          counters.learned++;
        }
      }
      if (changed || info.type === 'NBIRTH') save();
      return;
    }
    if (dataTypes.has(info.type)) {
      const table = tables[key] || {};
      let unknown = null;
      for (const m of ctx.msg.metrics) {
        if (!m || m.name || m.alias === null || m.alias === undefined) continue;
        const name = table[String(m.alias)];
        if (name !== undefined) {
          m.name = name;
          counters.resolved++;
        } else {
          counters.unknown++;
          (unknown ||= []).push(m.alias);
        }
      }
      if (unknown && !ctx.msg.__aliasUnknown) {
        Object.defineProperty(ctx.msg, '__aliasUnknown', { value: true, enumerable: false });
        log.warn('sparkplug: unknown alias', { topic: ctx.topic, aliases: unknown.slice(0, 10) });
        emit(unknownEvent, { reason: 'alias', aliases: unknown, group: info.group, node: info.node, device: info.device, key, type: info.type });
      }
    }
  }

  // ---------------------------------------------------------------- edge

  /** @param {string} uuid */
  function assign(uuid) {
    let a = byUuid.get(uuid);
    if (a !== undefined) return a;
    while (byAlias.has(nextAlias)) nextAlias++;
    a = nextAlias++;
    byUuid.set(uuid, a);
    byAlias.set(a, uuid);
    tableOf(edgeScope)[uuid] = a;
    counters.assigned++;
    save();
    return a;
  }

  /** @param {any} p */
  function uuidOf(p) {
    if (p === null || p === undefined) return undefined;
    if (typeof p === 'string') return p;
    return p.uuid;
  }

  /** @param {any} ctx */
  function edgeInbound(ctx) {
    if (!isSparkplugMsg(ctx)) return;
    const info = topicInfo(ctx, opts.captures);
    if (!info || !commandTypes.has(info.type)) return;
    for (const m of ctx.msg.metrics) {
      if (!m || m.alias === null || m.alias === undefined) continue;
      const u = byAlias.get(Number(m.alias));
      if (u !== undefined) {
        m.uuid = u;
        counters.resolved++;
      } else if (!m.name) {
        counters.unknown++;
        log.warn('sparkplug: command for unknown alias', { topic: ctx.topic, alias: m.alias });
      }
    }
  }

  return {
    async start() {
      await load();
    },
    async beforeInbound(route, ctx) {
      await load();
      if (role === 'host') hostInbound(ctx);
      else edgeInbound(ctx);
      return undefined;
    },
    async beforeRender(route, ctx) {
      if (role !== 'edge' || !route || !routes.has(route.name)) return undefined;
      await load();
      if (ctx && ctx.dryRun) return undefined;
      for (const p of (ctx && ctx.points) || []) {
        const u = uuidOf(p);
        if (u) assign(u);
      }
      return undefined;
    },
    functions() {
      return {
        /** Edge: alias of a point (PointView or uuid); undefined before its first birth. */
        spAlias: (p) => byUuid.get(uuidOf(p)),
        /** Host: metric name of an alias in a node/device scope key. */
        spAliasName: (key, alias) => {
          const t = tables[key];
          return t ? t[String(alias)] : undefined;
        },
      };
    },
    /** Edge: alias of a uuid (assigning one when `create` is true). */
    alias(uuid, create = false) {
      return create ? assign(uuid) : byUuid.get(uuid);
    },
    /** Edge: uuid of an alias. */
    uuidOf: (alias) => byAlias.get(Number(alias)),
    /** Host: the table for a scope key. */
    table: (key) => Object.assign({}, tables[key] || {}),
    status() {
      if (role === 'edge') return { role, scope: edgeScope, aliases: byUuid.size, next: nextAlias, counters: Object.assign({}, counters) };
      const sizes = {};
      for (const [k, t] of Object.entries(tables)) sizes[k] = Object.keys(t || {}).length;
      return { role, scope, tables: sizes, counters: Object.assign({}, counters) };
    },
  };
}

module.exports = { name: 'alias_table', roles: ['host', 'edge'], optionsSchema, create };
