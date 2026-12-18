'use strict';
/**
 * host_state — Sparkplug B 3.0 primary host STATE (docs/behaviors.md#host_state).
 *
 * Host role (we are the host application `hostId`):
 *  - the Will is `spBv1.0/STATE/<hostId>` = {"online":false,"timestamp":T},
 *    QoS 1, retained, where T is fixed when the Will is registered;
 *  - after connect it publishes {"online":true,"timestamp":T} retained;
 *  - when its own STATE topic says offline while it is connected (a late Will
 *    from an older session, or another client), it republishes online with a
 *    newer timestamp;
 *  - on a graceful stop it publishes {"online":false,"timestamp":T}.
 *
 * Edge role (we follow primary host `hostId`; empty = no primary host):
 *  - STATE messages arrive as the `sparkplug.state` event (from a `kind: event`
 *    route on `spBv1.0/STATE/{host}`). Messages for other hosts and messages
 *    older than the last accepted timestamp are ignored. Sparkplug 2.2
 *    `ONLINE`/`OFFLINE` strings are accepted.
 *  - transitions emit `host.online` / `host.offline` (birth_certificates waits
 *    for the primary before NBIRTH and publishes NDEATH when it goes away);
 *  - write lifetime follows the primary: `onHostOffline: release` emits
 *    `writeback.release` (cancel our held writes; new writes are still accepted,
 *    the operator kill switch is untouched);
 *    `release_after:<duration>` waits first; `keep` does nothing.
 *  - after a disconnect the primary state is unknown until STATE arrives again.
 *
 * Template vars: `host: {id, role, online, primary_online, timestamp}`.
 * Store key `host_state` may seed the last known primary state {online, timestamp}.
 */

const { helpers } = require('./sequence');

const { resolveOptions, logOf, clockOf, roleOf, toMs } = helpers;

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    hostId: { type: 'string', description: 'Host: our host application id. Edge: the primary host to follow (empty = none). Default "{{ params.host_id }}".' },
    namespace: { type: 'string', default: 'spBv1.0' },
    event: { type: 'string', default: 'sparkplug.state', description: 'Event carrying inbound STATE messages: {host, online, timestamp} or {host, msg}.' },
    qos: { enum: [0, 1, 2], default: 1 },
    retain: { type: 'boolean', default: true },
    publishOnStop: { type: 'boolean', default: true, description: 'Host: publish offline on a graceful stop.' },
    onHostOffline: { type: 'string', default: 'keep', description: 'Edge: keep | release | release_after:<duration>.' },
    storeKey: { type: 'string', default: 'host_state' },
  },
};

/**
 * Parse a STATE payload: Sparkplug 3.0 JSON or the 2.2 bare strings.
 * @param {any} v
 * @returns {{online: boolean, timestamp: number|null}|null}
 */
function parseState(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^online$/i.test(s)) return { online: true, timestamp: null };
    if (/^offline$/i.test(s)) return { online: false, timestamp: null };
    try { return parseState(JSON.parse(s)); } catch (_) { return null; }
  }
  if (typeof v === 'object') {
    if (v.base64 !== undefined) return parseState(Buffer.from(String(v.base64), 'base64').toString('utf8'));
    if (typeof v.online !== 'boolean' && typeof v.online !== 'string') return null;
    const online = typeof v.online === 'boolean' ? v.online : /^(true|online)$/i.test(v.online);
    const ts = Number(v.timestamp);
    return { online, timestamp: Number.isFinite(ts) ? ts : null };
  }
  return null;
}

/**
 * @param {any} options @param {any} api
 */
async function create(options = {}, api = {}) {
  const opts = await resolveOptions(Object.assign({ hostId: '{{ params.host_id }}' }, options), api);
  const log = logOf(api);
  const clock = clockOf(api);
  const role = roleOf(api);
  const store = api.store || null;
  const hostId = opts.hostId === undefined || opts.hostId === null ? '' : String(opts.hostId);
  const ns = opts.namespace || 'spBv1.0';
  const topic = `${ns}/STATE/${hostId}`;
  const eventName = opts.event || 'sparkplug.state';
  const qos = opts.qos === undefined ? 1 : Number(opts.qos);
  const retain = opts.retain !== false;
  const publishOnStop = opts.publishOnStop !== false;
  const policy = String(opts.onHostOffline || 'keep');
  const emit = (name, data) => { if (typeof api.emit === 'function') api.emit(name, data); };
  const offs = [];
  const counters = { received: 0, ignored: 0, stale: 0, transitions: 0, published: 0 };

  // ---- host
  let sessionTs = null;
  let connected = false;

  /** @param {boolean} online @param {number} ts */
  async function publishState(online, ts) {
    if (!hostId || typeof api.publishRaw !== 'function') return;
    await api.publishRaw({ topic, payload: Buffer.from(JSON.stringify({ online, timestamp: ts })), qos, retain, route: 'host_state' });
    counters.published++;
  }

  // ---- edge
  /** @type {{online: boolean|null, timestamp: number|null}} */
  const primary = { online: null, timestamp: null };
  let releaseTimer = null;
  let released = false;

  function cancelRelease() {
    if (releaseTimer !== null) {
      clock.clearTimeout(releaseTimer);
      releaseTimer = null;
    }
  }

  function release() {
    released = true;
    emit('writeback.release', { reason: 'primary host offline' });
  }

  function onPrimaryOffline() {
    if (policy === 'release') release();
    else {
      const m = /^release_after:(.+)$/.exec(policy);
      if (m) {
        cancelRelease();
        releaseTimer = clock.setTimeout(() => { releaseTimer = null; release(); }, toMs(m[1], 0));
      }
    }
    emit('host.offline', { host: hostId, timestamp: primary.timestamp });
  }

  function onPrimaryOnline() {
    cancelRelease();
    released = false;
    emit('host.online', { host: hostId, timestamp: primary.timestamp });
  }

  /** @param {any} d */
  function onStateEvent(d) {
    if (!d) return;
    const host = d.host !== undefined ? String(d.host) : d.t && d.t.host !== undefined ? String(d.t.host) : undefined;
    const st = parseState(d.msg !== undefined ? d.msg : d);
    counters.received++;
    if (!st || host !== hostId || !hostId) { counters.ignored++; return; }
    if (role === 'host') {
      if (!st.online && connected) {
        const ts = Math.max(clock.now(), (st.timestamp || 0) + 1);
        log.info('sparkplug: our STATE was set offline; republishing online', { host: hostId });
        publishState(true, ts).catch((e) => log.warn('host_state: publish failed', { error: e.message }));
      }
      return;
    }
    if (st.timestamp !== null && primary.timestamp !== null && st.timestamp < primary.timestamp) {
      counters.stale++;
      return;
    }
    const was = primary.online;
    primary.online = st.online;
    if (st.timestamp !== null) primary.timestamp = st.timestamp;
    if (was === st.online) return;
    counters.transitions++;
    if (st.online) onPrimaryOnline();
    else if (was === true) onPrimaryOffline();
    else emit('host.offline', { host: hostId, timestamp: primary.timestamp, initial: true });
  }

  return {
    async start() {
      if (typeof api.on === 'function') offs.push(api.on(eventName, onStateEvent));
      if (role === 'edge' && hostId && store) {
        const saved = await store.get(opts.storeKey || 'host_state');
        const st = parseState(saved);
        if (st) {
          primary.online = st.online;
          primary.timestamp = st.timestamp;
          if (st.online) emit('host.online', { host: hostId, timestamp: st.timestamp, initial: true });
        }
      }
    },
    async stop() {
      for (const off of offs.splice(0)) if (typeof off === 'function') off();
      cancelRelease();
      if (role === 'host' && connected && publishOnStop && sessionTs !== null) {
        await publishState(false, sessionTs).catch((e) => log.warn('host_state: offline publish failed', { error: e.message }));
      }
    },
    willMessage(will) {
      if (role !== 'host' || !hostId) return undefined;
      sessionTs = clock.now();
      return { topic, payload: Buffer.from(JSON.stringify({ online: false, timestamp: sessionTs })), qos, retain };
    },
    async onConnect() {
      connected = true;
      if (role === 'host' && hostId) {
        if (sessionTs === null) sessionTs = clock.now();
        await publishState(true, sessionTs);
      }
    },
    onDisconnect() {
      connected = false;
      if (role === 'edge') {
        // unknown until the retained STATE arrives on the next session
        primary.online = null;
      }
    },
    vars() {
      if (role === 'host') return { host: { id: hostId, role, online: connected, timestamp: sessionTs } };
      return { host: { id: hostId, role, primary_online: hostId ? primary.online === true : true, timestamp: primary.timestamp } };
    },
    /** Edge: last accepted primary host state. */
    primary: () => Object.assign({}, primary),
    status() {
      if (role === 'host') return { role, hostId, topic, connected, sessionTimestamp: sessionTs, counters: Object.assign({}, counters) };
      return { role, primaryHost: hostId || null, primary: Object.assign({}, primary), policy, released, counters: Object.assign({}, counters) };
    },
  };
}

module.exports = { name: 'host_state', setsWill: true, roles: ['host', 'edge'], optionsSchema, create, parseState };
