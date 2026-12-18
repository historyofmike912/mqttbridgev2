'use strict';
/**
 * session_death — Sparkplug B birth/death sequence (bdSeq) and the NDEATH Will
 * (docs/behaviors.md#session_death).
 *
 * Edge role: keeps the session epoch (bdSeq, 0..modulus-1) in the store and in
 * `session.epoch`. Before each MQTT connect the engine calls `willMessage()`:
 * the epoch is incremented when the previous value was used by a session (and
 * always on process start), then the NDEATH route (`route`, default `ndeath`)
 * is rendered and returned as the Will, so the NBIRTH published after the
 * connect and the registered Will carry the same bdSeq. A rebirth (NCMD) in
 * the same session keeps the epoch.
 *
 * Host role: records the bdSeq of each NBIRTH per node, and drops an NDEATH
 * whose bdSeq does not match the current birth (a stale Will from an older
 * session must not mark a live node offline). For a valid NDEATH/DDEATH it sets
 * `deathScope` to the uuids of the node's (device's) points, found in the
 * integration's persisted point registry by their attributes, so the router
 * marks exactly those points stale, also after a restart.
 *
 * Store (key `session_death`): edge {epoch}, host {births: {"<group>/<node>": bdSeq}}.
 */

const { helpers } = require('./sequence');

const { topicInfo, isSparkplugMsg, findMetric, resolveOptions, logOf, clockOf, roleOf, truthy } = helpers;

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    metric: { type: 'string', default: 'bdSeq', description: 'Name of the birth/death sequence metric.' },
    modulus: { type: 'integer', minimum: 2, default: 256 },
    route: { type: 'string', default: 'ndeath', description: 'Edge: outbound route rendered as the Will (NDEATH).' },
    qos: { enum: [0, 1, 2], default: 1, description: 'Edge: Will QoS.' },
    retain: { type: 'boolean', default: false, description: 'Edge: Will retain flag (Sparkplug: false).' },
    reconnectIfWillStale: { type: ['boolean', 'string'], default: false, description: 'Edge: when the integration joins an already-connected shared connection, reconnect so the Will is registered.' },
    captures: { type: 'object', additionalProperties: { type: 'string' } },
    birthTypes: { type: 'array', items: { type: 'string' }, default: ['NBIRTH'] },
    deathTypes: { type: 'array', items: { type: 'string' }, default: ['NDEATH'] },
    deviceDeathTypes: { type: 'array', items: { type: 'string' }, default: ['DDEATH'] },
    validate: { type: ['boolean', 'string'], default: true, description: 'Host: drop an NDEATH whose bdSeq does not match the current NBIRTH. The NF legacy profile turns this off (its rebirths change bdSeq without re-registering the Will).' },
    acceptUnknown: { type: ['boolean', 'string'], default: true, description: 'Host: accept an NDEATH for a node whose birth bdSeq is not known.' },
    scopeAttrs: {
      type: 'object',
      description: 'Host: point attributes that identify the group, node and device of an ingested point.',
      properties: { group: { type: 'string' }, node: { type: 'string' }, device: { type: 'string' } },
      additionalProperties: false,
    },
    storeKey: { type: 'string', default: 'session_death' },
  },
};

/** @param {any} v */
function asKey(v) {
  if (v === null || v === undefined) return undefined;
  return String(v);
}

/**
 * @param {any} options @param {any} api
 */
async function create(options = {}, api = {}) {
  const opts = await resolveOptions(options, api);
  const log = logOf(api);
  const clock = clockOf(api);
  const role = roleOf(api);
  const store = api.store || null;
  const storeKey = opts.storeKey || 'session_death';
  const metric = opts.metric || 'bdSeq';
  const modulus = Number(opts.modulus) > 1 ? Number(opts.modulus) : 256;
  const routeName = opts.route || 'ndeath';
  const qos = opts.qos === undefined ? 1 : Number(opts.qos);
  const retain = opts.retain === true;
  const birthTypes = new Set((opts.birthTypes || ['NBIRTH']).map((s) => String(s).toUpperCase()));
  const deathTypes = new Set((opts.deathTypes || ['NDEATH']).map((s) => String(s).toUpperCase()));
  const deviceDeathTypes = new Set((opts.deviceDeathTypes || ['DDEATH']).map((s) => String(s).toUpperCase()));
  const acceptUnknown = opts.acceptUnknown === undefined ? true : truthy(opts.acceptUnknown);
  const scopeAttrs = Object.assign({ group: 'sparkplug_group', node: 'edge_node_id', device: 'device_id' }, opts.scopeAttrs || {});
  const reconnectIfWillStale = truthy(opts.reconnectIfWillStale);
  const validate = opts.validate === undefined ? true : truthy(opts.validate);

  let state = null;
  async function load() {
    if (state) return state;
    const saved = store ? await store.get(storeKey) : null;
    state = saved && typeof saved === 'object' ? saved : {};
    if (!state.births || typeof state.births !== 'object') state.births = {};
    return state;
  }
  async function save() {
    if (store) await store.set(storeKey, state);
  }

  const counters = { wills: 0, sessions: 0, births: 0, deaths: 0, ignored: 0, unknown: 0 };
  const recent = [];
  function note(e) {
    recent.push(Object.assign({ ts: clock.now() }, e));
    while (recent.length > 50) recent.shift();
  }

  // ---------------------------------------------------------------- edge

  let epoch = null;
  let used = true; // process start always moves to a new epoch
  let willWhileConnected = false;

  function setEpoch(n) {
    epoch = n;
    if (api.session) api.session.epoch = n;
  }

  async function nextEpoch() {
    await load();
    if (epoch === null) {
      const prev = Number(state.epoch);
      setEpoch(Number.isInteger(prev) && prev >= 0 ? (prev + 1) % modulus : 0);
    } else if (used) {
      setEpoch((epoch + 1) % modulus);
    }
    used = false;
    state.epoch = epoch;
    await save();
    return epoch;
  }

  async function renderWill() {
    let msgs = null;
    if (typeof api.render === 'function') {
      try {
        msgs = await api.render(routeName, { trigger: 'death' });
      } catch (e) {
        log.warn('session_death: could not render the Will route', { route: routeName, error: e.message });
      }
    }
    const m = Array.isArray(msgs) ? msgs[0] : null;
    if (!m || !m.topic) return undefined;
    return { topic: m.topic, payload: m.buffer !== undefined ? m.buffer : m.payload, qos, retain };
  }

  // ---------------------------------------------------------------- host

  /** Point uuids of a node (or device) from the persisted point registry. */
  function scopeUuids(info, deviceOnly) {
    const points = store && typeof store.getSync === 'function' ? store.getSync('points') : null;
    if (!points || typeof points !== 'object') return [];
    const out = [];
    for (const [uuid, rec] of Object.entries(points)) {
      const a = (rec && rec.attrs) || {};
      if (asKey(a[scopeAttrs.node]) !== info.node) continue;
      if (info.group && a[scopeAttrs.group] !== undefined && asKey(a[scopeAttrs.group]) !== info.group) continue;
      if (deviceOnly && asKey(a[scopeAttrs.device] ?? '') !== info.device) continue;
      out.push(uuid);
    }
    return out;
  }

  /** Captures object for the router's own scope lookup (points seen since start). */
  function capturesScope(ctx, withDevice) {
    const c = Object.assign({ group: 'group', node: 'node', device: 'device' }, opts.captures || {});
    const t = ctx.t || {};
    const out = {};
    if (t[c.group] !== undefined && t[c.group] !== '') out[c.group] = t[c.group];
    out[c.node] = t[c.node];
    if (withDevice && t[c.device]) out[c.device] = t[c.device];
    return out;
  }

  /** @param {any} msg */
  function bdSeqOf(msg) {
    const m = findMetric(msg, metric);
    if (!m || m.value === null || m.value === undefined) return undefined;
    return String(m.value);
  }

  async function hostBefore(route, ctx) {
    if (!isSparkplugMsg(ctx)) return undefined;
    const info = topicInfo(ctx, opts.captures);
    if (!info) return undefined;
    if (deathTypes.has(info.type)) {
      await load();
      const got = bdSeqOf(ctx.msg);
      const known = state.births[info.nodeKey];
      if (!validate) {
        // accept every NDEATH
      } else if (known === undefined || known === null) {
        if (!acceptUnknown) {
          counters.unknown++;
          note({ kind: 'unknown', node: info.nodeKey, bdSeq: got });
          return { drop: true };
        }
      } else if (got === undefined || asKey(known) !== got) {
        counters.ignored++;
        note({ kind: 'mismatch', node: info.nodeKey, bdSeq: got, current: asKey(known) });
        log.info('sparkplug: ignoring NDEATH with a stale bdSeq', { node: info.nodeKey, bdSeq: got, current: asKey(known) });
        return { drop: true };
      }
      const uuids = scopeUuids(info, false);
      return { vars: { deathScope: uuids.length ? uuids : capturesScope(ctx, false) } };
    }
    if (deviceDeathTypes.has(info.type)) {
      const uuids = scopeUuids(info, true);
      return { vars: { deathScope: uuids.length ? uuids : capturesScope(ctx, true) } };
    }
    return undefined;
  }

  async function hostAfter(route, ctx) {
    if (!isSparkplugMsg(ctx)) return;
    const info = topicInfo(ctx, opts.captures);
    if (!info) return;
    if (birthTypes.has(info.type)) {
      if (ctx.msg.__bdSeqSeen) return;
      Object.defineProperty(ctx.msg, '__bdSeqSeen', { value: true, enumerable: false });
      await load();
      const got = bdSeqOf(ctx.msg);
      if (got === undefined) {
        log.warn('sparkplug: NBIRTH without bdSeq', { topic: ctx.topic });
        note({ kind: 'missing', node: info.nodeKey });
        return;
      }
      state.births[info.nodeKey] = /^\d+$/.test(got) && Number.isSafeInteger(Number(got)) ? Number(got) : got;
      counters.births++;
      await save();
    } else if (deathTypes.has(info.type)) {
      if (ctx.msg.__bdSeqDeath) return;
      Object.defineProperty(ctx.msg, '__bdSeqDeath', { value: true, enumerable: false });
      counters.deaths++;
      note({ kind: 'death', node: info.nodeKey, bdSeq: bdSeqOf(ctx.msg) });
    }
  }

  return {
    async start() {
      await load();
      if (role === 'edge' && epoch === null && Number.isInteger(Number(state.epoch)) && api.session) {
        // expose the last epoch until the next willMessage() moves it
        api.session.epoch = Number(state.epoch);
      }
    },
    async willMessage(will) {
      if (role !== 'edge') return undefined;
      await nextEpoch();
      counters.wills++;
      const st = api.connection && typeof api.connection.stats === 'function' ? api.connection.stats() : null;
      willWhileConnected = !!(st && st.state === 'connected');
      const w = await renderWill();
      return w === undefined ? will : w;
    },
    async onConnect() {
      if (role !== 'edge') return;
      used = true;
      counters.sessions++;
      if (willWhileConnected && reconnectIfWillStale && api.connection && typeof api.connection.reconnect === 'function') {
        willWhileConnected = false;
        log.info('session_death: reconnecting so the NDEATH Will is registered');
        await api.connection.reconnect('register Sparkplug NDEATH will');
      }
    },
    beforeInbound(route, ctx) {
      if (role !== 'host') return undefined;
      return hostBefore(route, ctx);
    },
    afterInbound(route, ctx) {
      if (role !== 'host') return undefined;
      return hostAfter(route, ctx);
    },
    /** Edge: current bdSeq. */
    epoch: () => epoch,
    /** Host: bdSeq of the current birth of a node. */
    birth: (nodeKey) => (state && state.births[nodeKey] !== undefined ? state.births[nodeKey] : undefined),
    status() {
      if (role === 'edge') return { role, epoch, modulus, counters: Object.assign({}, counters) };
      return { role, births: state ? Object.assign({}, state.births) : {}, counters: Object.assign({}, counters), recent: recent.slice(-20) };
    },
  };
}

module.exports = { name: 'session_death', setsWill: true, roles: ['host', 'edge'], optionsSchema, create };
