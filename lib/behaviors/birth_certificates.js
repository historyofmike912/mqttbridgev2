'use strict';
/**
 * birth_certificates — Sparkplug B births, deaths and rebirths
 * (docs/behaviors.md#birth_certificates).
 *
 * Edge role (owns the `birth` and `death` triggers):
 *  - on every MQTT session (and on `sparkplug.rebirth`, i.e. NCMD
 *    "Node Control/Rebirth" = true) publishes NBIRTH, then one DBIRTH per
 *    device group (split into pages of `pageSize` points when set), in that
 *    order, each carrying current values;
 *  - with `waitForHost`, births wait for `host.online` (host_state). On
 *    `host.offline` it publishes NDEATH and, with `onHostOffline: reconnect`,
 *    reconnects so the next session gets a new bdSeq and Will;
 *  - data routes (`dataRoutes`, default `ddata`) are skipped until the node is
 *    born. A data message for a device that has no DBIRTH in the current node
 *    generation, that carries a point missing from the device's DBIRTH, or
 *    whose value no longer fits the birth datatype, first triggers a DBIRTH of
 *    that device;
 *  - devices born in the previous generation but gone now get a DDEATH;
 *  - on a graceful stop it publishes NDEATH;
 *  - `$spDatatype(p)` gives the datatype fixed for a point at its DBIRTH
 *    (inferred from the value type: `datatypes` option).
 *  List birth_certificates **before** `sequence`, so a skipped render does not
 *  consume a seq.
 *
 * Host role:
 *  - tracks which nodes and devices are born (NBIRTH/DBIRTH/NDEATH/DDEATH);
 *  - requests a rebirth (NCMD "Node Control/Rebirth" = true) for data from an
 *    unknown node or device, for an unknown alias (`sparkplug.unknown` from
 *    alias_table), and for a seq gap that is not filled within
 *    `reorderTimeout` (`sparkplug.seq_gap` / `sparkplug.seq_ok` from
 *    sequence); at most once per `minInterval` per node.
 */

const { helpers } = require('./sequence');

const { topicInfo, isSparkplugMsg, resolveOptions, logOf, clockOf, roleOf, toMs, truthy } = helpers;

const DEFAULT_DATATYPES = { boolean: 'Boolean', number: 'Double', string: 'String', null: 'Double' };

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    // edge
    nodeRoute: { type: 'string', default: 'nbirth' },
    deviceRoute: { type: 'string', default: 'dbirth' },
    dataRoutes: { type: 'array', items: { type: 'string' }, default: ['ddata'], description: 'Edge: device data routes that need a DBIRTH first.' },
    nodeDeathRoute: { type: 'string', default: 'ndeath' },
    deviceDeathRoute: { type: 'string', default: 'ddeath' },
    pageSize: { type: ['integer', 'string'], default: 0, description: 'Edge: most metrics per DBIRTH message (0 = one message per device).' },
    waitForHost: { type: ['boolean', 'string'], default: false, description: 'Edge: wait for the primary host (host_state) before NBIRTH.' },
    onHostOffline: { enum: ['reconnect', 'death', 'none'], default: 'reconnect', description: 'Edge, with waitForHost: what to do when the primary host goes offline.' },
    rebirthEvent: { type: 'string', default: 'sparkplug.rebirth', description: 'Edge: event that triggers a full rebirth.' },
    rebirthOnNewPoint: { type: 'boolean', default: true },
    rebirthOnTypeChange: { type: 'boolean', default: true },
    deathOnStop: { type: 'boolean', default: true },
    datatypes: {
      type: 'object',
      description: 'Edge: datatype for each JS value type at birth: {boolean, number, string, null}.',
      properties: { boolean: { type: 'string' }, number: { type: 'string' }, string: { type: 'string' }, null: { type: 'string' } },
      additionalProperties: false,
    },
    // host
    captures: { type: 'object', additionalProperties: { type: 'string' } },
    reorderTimeout: { type: ['number', 'string'], default: '2s', description: 'Host: wait this long for a missing seq before requesting a rebirth (0 = at once).' },
    minInterval: { type: ['number', 'string'], default: '10s', description: 'Host: at most one rebirth request per node per interval.' },
    requestOnUnknown: { type: ['boolean', 'string'], default: true, description: 'Host: request a rebirth for data from an unknown node/device/alias.' },
    rebirth: {
      type: 'object',
      additionalProperties: false,
      properties: {
        topic: { type: 'string', default: '{ns}/{group}/NCMD/{node}' },
        namespace: { type: 'string', default: 'spBv1.0' },
        metric: { type: 'string', default: 'Node Control/Rebirth' },
        codec: { type: 'string', description: 'Codec name for the NCMD (default: the definition\'s single/first sparkplug codec).' },
        qos: { enum: [0, 1, 2], default: 0 },
      },
    },
    gapEvent: { type: 'string', default: 'sparkplug.seq_gap' },
    okEvent: { type: 'string', default: 'sparkplug.seq_ok' },
    unknownEvent: { type: 'string', default: 'sparkplug.unknown' },
    storeKey: { type: 'string', default: 'birth_certificates', description: 'Host: store key that may seed known nodes.' },
  },
};

/** Sparkplug datatypes that accept each JS value type. */
const ACCEPTS = {
  boolean: new Set(['boolean']),
  number: new Set(['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64', 'float', 'double', 'datetime']),
  string: new Set(['string', 'text', 'uuid']),
};

/**
 * @param {any} options @param {any} api
 */
async function create(options = {}, api = {}) {
  const opts = await resolveOptions(options, api, ['reorderTimeout', 'minInterval']);
  const log = logOf(api);
  const clock = clockOf(api);
  const role = roleOf(api);
  const emit = (name, data) => { if (typeof api.emit === 'function') api.emit(name, data); };
  const offs = [];
  const recent = [];
  function note(e) {
    recent.push(Object.assign({ ts: clock.now() }, e));
    while (recent.length > 50) recent.shift();
  }

  // ================================================================ edge
  const nodeRoute = opts.nodeRoute || 'nbirth';
  const deviceRoute = opts.deviceRoute || 'dbirth';
  const dataRoutes = new Set(opts.dataRoutes || ['ddata']);
  const nodeDeathRoute = opts.nodeDeathRoute || 'ndeath';
  const deviceDeathRoute = opts.deviceDeathRoute || 'ddeath';
  const pageSize = Math.max(0, Number(opts.pageSize) || 0);
  const waitForHost = truthy(opts.waitForHost);
  const onHostOffline = opts.onHostOffline || 'reconnect';
  const rebirthEvent = opts.rebirthEvent || 'sparkplug.rebirth';
  const rebirthOnNewPoint = opts.rebirthOnNewPoint !== false;
  const rebirthOnTypeChange = opts.rebirthOnTypeChange !== false;
  const deathOnStop = opts.deathOnStop !== false;
  const datatypes = Object.assign({}, DEFAULT_DATATYPES, opts.datatypes || {});

  let connected = false;
  let hostOnline = !waitForHost;
  let nodeBorn = false;
  let generation = 0;
  /** @type {Map<string, {gen: number, uuids: Set<string>}>} */
  const born = new Map();
  /** @type {Map<string, string>} uuid → datatype name fixed at birth */
  const types = new Map();
  /** @type {Map<string, Promise<boolean>>} */
  const inflight = new Map();
  let birthing = null;
  let again = false;
  const counters = { nbirth: 0, dbirth: 0, ndeath: 0, ddeath: 0, rebirths: 0, skipped: 0, requests: 0, suppressed: 0 };

  /** @param {any} v */
  function jsType(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean') return 'boolean';
    if (typeof v === 'number') return 'number';
    return 'string';
  }

  /** @param {string} uuid @param {any} value */
  function inferType(uuid, value) {
    const jt = jsType(value);
    if (jt === 'null') return types.get(uuid) || datatypes.null;
    return datatypes[jt];
  }

  /** True when the point's current value cannot be sent with its birth datatype. */
  function typeChanged(p) {
    const jt = jsType(p.value);
    if (jt === 'null') return false;
    const dt = types.get(p.uuid);
    if (!dt) return false;
    return !ACCEPTS[jt].has(String(dt).toLowerCase());
  }

  async function publish(route, input) {
    if (typeof api.publish !== 'function') throw new Error('api.publish is not available');
    return api.publish(route, input);
  }

  /** @param {string} device @param {any} [hint] group {key, device, asset, points} */
  function birthDevice(device, hint) {
    if (inflight.has(device)) return inflight.get(device);
    const p = (async () => {
      let g = null;
      try {
        const groups = typeof api.groups === 'function' ? api.groups(deviceRoute) : [];
        g = (groups || []).find((x) => x.device === device || x.key === device) || null;
      } catch (_) { g = null; }
      if (!g && hint) g = hint;
      if (!g) return false;
      const points = g.points || [];
      const pages = [];
      if (pageSize > 0 && points.length > pageSize) for (let i = 0; i < points.length; i += pageSize) pages.push(points.slice(i, i + pageSize));
      else pages.push(points);
      const gen = generation;
      for (const page of pages) {
        await publish(deviceRoute, { group: { key: g.key ?? device, device, asset: g.asset || {}, points: page }, points: page, trigger: 'birth' });
        counters.dbirth++;
        // the DBIRTH carried these values: the next DDATA must not repeat them
        if (typeof api.markPublished === 'function') for (const r of dataRoutes) api.markPublished(r, page);
      }
      if (gen === generation) born.set(device, { gen, uuids: new Set(points.map((x) => x.uuid)) });
      return true;
    })().finally(() => inflight.delete(device));
    inflight.set(device, p);
    return p;
  }

  async function doFullBirth(reason) {
    generation++;
    nodeBorn = false;
    const previous = new Set(born.keys());
    born.clear();
    await publish(nodeRoute, { trigger: 'birth' });
    counters.nbirth++;
    nodeBorn = true;
    note({ kind: 'birth', reason, generation });
    let groups = [];
    try { groups = (typeof api.groups === 'function' ? api.groups(deviceRoute) : []) || []; } catch (_) { groups = []; }
    for (const g of groups) {
      const device = g.device ?? g.key;
      if (device === undefined || device === null || device === '') continue;
      previous.delete(String(device));
      const b = born.get(String(device));
      if (b && b.gen === generation) continue; // already born by a data render in this generation
      try {
        await birthDevice(String(device), g);
      } catch (e) {
        log.warn('sparkplug: DBIRTH failed', { device, error: e.message });
      }
    }
    for (const device of previous) {
      try {
        await publish(deviceDeathRoute, { group: { key: device, device, asset: {}, points: [] }, points: [], trigger: 'death' });
        counters.ddeath++;
      } catch (e) {
        log.debug('sparkplug: DDEATH not published', { device, error: e.message });
      }
    }
  }

  /** @param {string} reason */
  function fullBirth(reason) {
    if (!connected || !hostOnline) return Promise.resolve();
    if (birthing) {
      again = true;
      return birthing;
    }
    birthing = (async () => {
      do {
        again = false;
        try {
          await doFullBirth(reason);
        } catch (e) {
          nodeBorn = false;
          log.warn('sparkplug: birth failed', { reason, error: e.message });
        }
      } while (again && connected && hostOnline);
    })().finally(() => { birthing = null; });
    return birthing;
  }

  async function nodeDeath(reason) {
    if (!nodeBorn) return;
    nodeBorn = false;
    born.clear();
    try {
      await publish(nodeDeathRoute, { trigger: 'death' });
      counters.ndeath++;
      note({ kind: 'death', reason });
    } catch (e) {
      log.warn('sparkplug: NDEATH not published', { reason, error: e.message });
    }
  }

  async function edgeBeforeRender(route, ctx) {
    if (!route) return undefined;
    if (route.name === deviceRoute) {
      if (ctx && ctx.dryRun) return undefined;
      for (const p of (ctx && ctx.points) || []) if (p && p.uuid) types.set(p.uuid, inferType(p.uuid, p.value));
      return undefined;
    }
    if (!dataRoutes.has(route.name)) return undefined;
    if (ctx && ctx.dryRun) return undefined;
    if (!nodeBorn) {
      counters.skipped++;
      return { skip: true };
    }
    const device = ctx.group && (ctx.group.device ?? ctx.group.key);
    if (device === undefined || device === null || device === '') {
      counters.skipped++;
      return { skip: true };
    }
    const points = ctx.points || [];
    const b = born.get(String(device));
    const need = !b || b.gen !== generation
      || (rebirthOnNewPoint && points.some((p) => !b.uuids.has(p.uuid)))
      || (rebirthOnTypeChange && points.some(typeChanged));
    if (need) {
      try {
        const ok = await birthDevice(String(device), { key: ctx.group.key ?? device, device: String(device), asset: ctx.group.asset || {}, points });
        if (!ok) { counters.skipped++; return { skip: true }; }
      } catch (e) {
        log.warn('sparkplug: DBIRTH before DDATA failed', { device, error: e.message });
        counters.skipped++;
        return { skip: true };
      }
    }
    return undefined;
  }

  // ================================================================ host
  const reorderTimeout = toMs(opts.reorderTimeout, 2000);
  const minInterval = toMs(opts.minInterval, 10000);
  const requestOnUnknown = opts.requestOnUnknown === undefined ? true : truthy(opts.requestOnUnknown);
  const rb = Object.assign({ topic: '{ns}/{group}/NCMD/{node}', namespace: 'spBv1.0', metric: 'Node Control/Rebirth', qos: 0 }, opts.rebirth || {});
  /** @type {Map<string, {group: string, node: string, born: boolean, devices: Set<string>}>} */
  const nodes = new Map();
  /** @type {Map<string, number>} */
  const lastRequest = new Map();
  /** @type {Map<string, any>} */
  const reorderTimers = new Map();

  function codecName() {
    if (rb.codec) return rb.codec;
    const def = api.protocol && (api.protocol.definition || api.protocol);
    const codecs = (def && def.codecs) || {};
    const names = Object.keys(codecs);
    return names.find((n) => codecs[n] && codecs[n].type === 'sparkplug_b') || names[0];
  }

  /** @param {{group: string, node: string, device?: string}} info @param {string} reason */
  async function requestRebirth(info, reason) {
    const key = `${info.group}/${info.node}`;
    const now = clock.now();
    const last = lastRequest.get(key);
    if (last !== undefined && now - last < minInterval) {
      counters.suppressed++;
      return false;
    }
    lastRequest.set(key, now);
    const t = reorderTimers.get(key);
    if (t !== undefined) { clock.clearTimeout(t); reorderTimers.delete(key); }
    const topic = String(rb.topic).replace(/\{ns\}/g, rb.namespace).replace(/\{group\}/g, info.group).replace(/\{node\}/g, info.node);
    const payload = { timestamp: now, metrics: [{ name: rb.metric, datatype: 'Boolean', value: true }] };
    counters.requests++;
    note({ kind: 'rebirth_request', node: key, device: info.device || undefined, reason });
    log.info('sparkplug: requesting rebirth', { node: key, reason });
    try {
      if (typeof api.publishRaw !== 'function') throw new Error('api.publishRaw is not available');
      await api.publishRaw({ topic, payload, codec: codecName(), qos: Number(rb.qos) || 0, retain: false, route: 'rebirth' });
      emit('sparkplug.rebirth_requested', { group: info.group, node: info.node, device: info.device, reason });
      return true;
    } catch (e) {
      log.warn('sparkplug: rebirth request failed', { node: key, error: e.message });
      return false;
    }
  }

  function fire(info, reason) {
    requestRebirth(info, reason).catch((e) => log.warn('sparkplug: rebirth request failed', { error: e.message }));
  }

  /** @param {any} d */
  function onGap(d) {
    if (!d || !d.node) return;
    const key = `${d.group}/${d.node}`;
    if (reorderTimeout <= 0) { fire(d, 'seq gap'); return; }
    if (reorderTimers.has(key)) return;
    reorderTimers.set(key, clock.setTimeout(() => {
      reorderTimers.delete(key);
      fire(d, 'seq gap (reorder timeout)');
    }, reorderTimeout));
  }

  /** @param {any} d */
  function onOk(d) {
    if (!d || !d.node) return;
    const key = `${d.group}/${d.node}`;
    const t = reorderTimers.get(key);
    if (t !== undefined) { clock.clearTimeout(t); reorderTimers.delete(key); }
  }

  /** @param {any} d */
  function onUnknown(d) {
    if (!d || !d.node || !requestOnUnknown) return;
    fire(d, `unknown ${d.reason || 'metric'}`);
  }

  function hostAfterInbound(route, ctx) {
    if (!isSparkplugMsg(ctx)) return;
    const info = topicInfo(ctx, opts.captures);
    if (!info) return;
    if (ctx.msg.__birthSeen) return; // several routes matched the same message
    Object.defineProperty(ctx.msg, '__birthSeen', { value: true, enumerable: false });
    const n = nodes.get(info.nodeKey);
    const unknown = (what) => { if (requestOnUnknown) fire(info, what); };
    switch (info.type) {
      case 'NBIRTH':
        nodes.set(info.nodeKey, { group: info.group, node: info.node, born: true, devices: new Set() });
        onOk(info);
        break;
      case 'DBIRTH':
        if (!n || !n.born) unknown('unknown node');
        else n.devices.add(info.device);
        break;
      case 'NDATA':
        if (!n || !n.born) unknown('unknown node');
        break;
      case 'DDATA':
        if (!n || !n.born) unknown('unknown node');
        else if (!n.devices.has(info.device)) unknown('unknown device');
        break;
      case 'DDEATH':
        if (n) n.devices.delete(info.device);
        break;
      case 'NDEATH':
        if (n) { n.born = false; n.devices.clear(); }
        onOk(info);
        break;
      default:
        break;
    }
  }

  // ================================================================ instance
  return {
    triggers: role === 'edge' ? ['birth', 'death'] : [],
    async start() {
      if (role === 'host' && api.store) {
        // The store key `birth_certificates` may seed known nodes
        // {nodes: {"<group>/<node>": {devices: [..]}}} (fixtures, diagnostics); live
        // state is not persisted, so after a restart unknown nodes are asked to rebirth.
        const seed = await api.store.get(opts.storeKey || 'birth_certificates');
        const ns = seed && seed.nodes && typeof seed.nodes === 'object' ? seed.nodes : {};
        for (const [k, v] of Object.entries(ns)) {
          const i = k.lastIndexOf('/');
          nodes.set(k, { group: i >= 0 ? k.slice(0, i) : '', node: i >= 0 ? k.slice(i + 1) : k, born: true, devices: new Set((v && v.devices) || []) });
        }
      }
      if (typeof api.on !== 'function') return;
      if (role === 'edge') {
        offs.push(api.on(rebirthEvent, () => {
          counters.rebirths++;
          return fullBirth('rebirth request');
        }));
        offs.push(api.on('host.online', () => {
          if (!waitForHost) return undefined;
          hostOnline = true;
          if (connected && !nodeBorn) return fullBirth('primary host online');
          return undefined;
        }));
        offs.push(api.on('host.offline', async () => {
          if (!waitForHost) return;
          hostOnline = false;
          if (!nodeBorn) return;
          if (onHostOffline === 'none') return;
          await nodeDeath('primary host offline');
          if (onHostOffline === 'reconnect' && api.connection && typeof api.connection.reconnect === 'function') {
            await api.connection.reconnect('Sparkplug primary host offline');
          }
        }));
      } else {
        offs.push(api.on(opts.gapEvent || 'sparkplug.seq_gap', onGap));
        offs.push(api.on(opts.okEvent || 'sparkplug.seq_ok', onOk));
        offs.push(api.on(opts.unknownEvent || 'sparkplug.unknown', onUnknown));
      }
    },
    async stop() {
      if (role === 'edge' && connected && deathOnStop) await nodeDeath('stopping');
      for (const off of offs.splice(0)) if (typeof off === 'function') off();
      for (const t of reorderTimers.values()) clock.clearTimeout(t);
      reorderTimers.clear();
    },
    async onConnect() {
      if (role !== 'edge') return;
      // A new MQTT session (also after a credential refresh, which skips onDisconnect)
      // always starts with a full birth.
      connected = true;
      nodeBorn = false;
      await fullBirth('connect');
    },
    onDisconnect() {
      if (role !== 'edge') return;
      connected = false;
      nodeBorn = false;
      if (waitForHost) hostOnline = false;
    },
    beforeRender(route, ctx) {
      if (role !== 'edge') return undefined;
      return edgeBeforeRender(route, ctx);
    },
    afterInbound(route, ctx) {
      if (role !== 'host') return;
      hostAfterInbound(route, ctx);
    },
    functions() {
      return {
        /** Edge: Sparkplug datatype of a point (fixed at its DBIRTH, else inferred). */
        spDatatype: (p) => {
          if (!p) return datatypes.null;
          const u = typeof p === 'string' ? p : p.uuid;
          if (types.has(u)) return types.get(u);
          return inferType(u, typeof p === 'string' ? null : p.value);
        },
      };
    },
    /** Edge: publish NBIRTH + all DBIRTHs now. */
    rebirth: (reason) => fullBirth(reason || 'manual'),
    /** Host: send a rebirth request for a node (rate-limited). */
    requestRebirth: (group, node, reason) => requestRebirth({ group, node }, reason || 'manual'),
    isBorn: (device) => (device === undefined ? nodeBorn : !!(born.get(device) && born.get(device).gen === generation)),
    status() {
      if (role === 'edge') {
        return {
          role, connected, hostOnline, waitForHost, nodeBorn, generation,
          devices: [...born.entries()].filter(([, b]) => b.gen === generation).map(([d, b]) => ({ device: d, metrics: b.uuids.size })),
          counters: Object.assign({}, counters), recent: recent.slice(-20),
        };
      }
      return {
        role, reorderTimeout, minInterval,
        nodes: [...nodes.entries()].map(([k, n]) => ({ node: k, born: n.born, devices: [...n.devices] })),
        pendingReorder: [...reorderTimers.keys()],
        counters: Object.assign({}, counters), recent: recent.slice(-20),
      };
    },
  };
}

module.exports = { name: 'birth_certificates', roles: ['host', 'edge'], optionsSchema, create };
