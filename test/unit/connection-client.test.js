/**
 * MqttConnection against a scripted fake mqtt.js client (no network), with
 * fake timers: backoff timing, auth floor, proactive refresh, credential
 * injection, subscription tracking, in-flight semaphore, payload guard.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import mqttReal from 'mqtt';
import conn from '../../lib/connection/index.js';
import { refreshingSource, staticSource } from '../../lib/connection/credential-source.js';
import tp from '../../lib/connection/topic-policy.js';

const { MqttConnection, Backoff } = conn;

/** Scripted fake of the mqtt.js client surface MqttConnection uses. */
function fakeMqtt() {
  const outcomes = []; // 'ok' | {refuse: code} | {error: code} | {tls: code}
  const created = [];
  const lib = {
    Store: mqttReal.Store,
    connect(url, options) {
      const c = new EventEmitter();
      c.options = options;
      c.connected = false;
      c.attempts = [];
      c.published = [];
      c.subscribed = [];
      c.unsubscribed = [];
      c.storesSeen = [];
      c.pendingPub = [];
      c.autoAck = true;
      c.grant = (filter, qos) => qos;
      const open = () => {
        const stream = new EventEmitter();
        stream.writable = true;
        stream.destroyed = false;
        stream.destroy = () => {
          if (stream.destroyed) return;
          stream.destroyed = true;
          c.connected = false;
          Promise.resolve().then(() => c.emit('close'));
        };
        stream.end = (buf) => {
          stream.ended = buf;
          stream.destroy();
        };
        c.stream = stream;
        c.attempts.push({ username: c.options.username, password: c.options.password, will: c.options.will, authenticationData: c.options.properties && c.options.properties.authenticationData });
        const o = outcomes.length ? outcomes.shift() : 'ok';
        Promise.resolve().then(() => {
          if (o === 'ok' || o.ok) {
            c.connected = true;
            c.emit('connect', { sessionPresent: !!(o.ok && o.sessionPresent) });
          } else if (o.refuse != null) {
            const e = new Error(`Connection refused: ${o.refuse}`);
            e.code = o.refuse;
            c.emit('error', e);
            stream.destroy();
          } else {
            const e = new Error(o.error || o.tls);
            e.code = o.error || o.tls;
            c.emit('error', e);
            stream.destroy();
          }
        });
      };
      c.connect = () => open();
      c.reconnect = (opts) => {
        c.storesSeen.push(opts);
        c.emit('reconnect');
        open();
      };
      c.publish = (topic, payload, opts, cb) => {
        c.published.push({ topic, payload, opts });
        if (c.autoAck) Promise.resolve().then(() => cb(null));
        else c.pendingPub.push(cb);
      };
      c.subscribeAsync = async (req) => {
        c.subscribed.push(req);
        return Object.entries(req).map(([topic, o]) => ({ topic, qos: c.grant(topic, o.qos) }));
      };
      c.unsubscribeAsync = async (list) => {
        c.unsubscribed.push(list);
      };
      c.end = (force, opts, cb) => {
        c.connected = false;
        if (cb) cb();
      };
      created.push(c);
      return c;
    },
  };
  return { lib, outcomes, created };
}

function resolvedFor(overrides = {}) {
  return {
    id: 't',
    provider: 'generic',
    url: 'mqtt://localhost:1883',
    mqttOptions: { protocolVersion: 4, clientId: 'c', clean: true, reconnectPeriod: 0 },
    credentialSource: staticSource({ username: 'u', password: 'p' }),
    topicMapper: tp.identityMapper(),
    locks: [],
    constraints: { maxQos: 2, retain: 'allowed', protocolVersions: ['3.1.1', '5'], maxPayloadBytes: null, maxSubscriptions: null, topicPolicy: 'free' },
    reconnect: { initialDelayMs: 1000, maxDelayMs: 8000, multiplier: 2, jitter: 0, authFailureDelayMs: 30000, refreshRatio: 0.8 },
    publish: { qos: 1, retain: false, maxInflight: 2, maxPayloadBytes: null },
    will: null,
    endpoint: {},
    warnings: [],
    ...overrides,
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
/** microtasks + zero-delay timers (immediate reconnects are scheduled with setTimeout 0) */
const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await flush();
    await vi.advanceTimersByTimeAsync(0);
  }
};

describe('Backoff', () => {
  it('grows exponentially, caps, jitters within bounds, floors auth failures and resets', () => {
    const b = new Backoff({ initialDelayMs: 100, maxDelayMs: 1000, multiplier: 2, jitter: 0, authFailureDelayMs: 5000 });
    expect([1, 2, 3, 4, 5, 6].map(() => b.next('network'))).toEqual([100, 200, 400, 800, 1000, 1000]);
    expect(b.next('auth')).toBe(5000);
    expect(b.next('refresh')).toBe(0);
    expect(b.next('manual')).toBe(0);
    b.reset();
    expect(b.next()).toBe(100);
    const lo = new Backoff({ initialDelayMs: 1000, jitter: 0.5, random: () => 0 });
    const hi = new Backoff({ initialDelayMs: 1000, jitter: 0.5, random: () => 0.999999 });
    expect(lo.next()).toBe(500);
    expect(hi.next()).toBe(1500);
  });

  it('refresh does not advance the failure count', () => {
    const b = new Backoff({ initialDelayMs: 100, jitter: 0 });
    b.next('refresh');
    expect(b.next()).toBe(100);
  });
});

describe('MqttConnection (fake client)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_700_000_000_000 }));
  afterEach(() => vi.useRealTimers());

  it('backs off 1s, 2s, 4s, 8s, 8s on network failures, then resets after CONNACK', async () => {
    const f = fakeMqtt();
    f.outcomes.push(...Array(5).fill({ error: 'ECONNREFUSED' }), 'ok', { error: 'ECONNRESET' });
    const c = new MqttConnection(resolvedFor(), { mqtt: f.lib });
    const states = [];
    c.on('status', (s) => states.push(s.state));
    await c.start();
    const client = f.created[0];
    expect(client.attempts).toHaveLength(1);
    const delays = [];
    for (let i = 0; i < 5; i++) {
      delays.push(c.stats().nextAttemptAt - Date.now());
      await vi.advanceTimersByTimeAsync(delays[i]);
      await settle();
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 8000]);
    expect(client.attempts).toHaveLength(6);
    expect(c.stats().state).toBe('connected');
    expect(states).toEqual(['connecting', 'reconnecting', 'connected']);
    // reconnects always pass the same stores (mqtt.js would otherwise drop QoS 1 state)
    expect(client.storesSeen.every((s) => s.incomingStore === c._incomingStore && s.outgoingStore === c._outgoingStore)).toBe(true);
    client.stream.destroy(); // network loss after a successful connect
    await settle();
    expect(c.stats().nextAttemptAt - Date.now()).toBe(1000);
    await c.stop();
    expect(c.status.state).toBe('stopped');
  });

  it('waits at least authFailureDelayMs after a CONNACK auth refusal and forces fresh credentials', async () => {
    const f = fakeMqtt();
    f.outcomes.push({ refuse: 5 }, 'ok');
    let n = 0;
    const src = refreshingSource({ kind: 'test', generate: async () => ({ username: 'u', password: `p${++n}` }) });
    const c = new MqttConnection(resolvedFor({ credentialSource: src }), { mqtt: f.lib });
    const statuses = [];
    c.on('status', (s) => statuses.push(s));
    await c.start();
    expect(statuses.at(-1)).toMatchObject({ state: 'auth_failed', reason: expect.stringMatching(/not authorized/) });
    expect(c.stats().nextAttemptAt - Date.now()).toBe(30000);
    await vi.advanceTimersByTimeAsync(29999);
    expect(f.created[0].attempts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(f.created[0].attempts.map((a) => a.password)).toEqual(['p1', 'p2']);
    expect(c.stats().state).toBe('connected');
    await c.stop();
  });

  it('reports TLS errors as tls_error', async () => {
    const f = fakeMqtt();
    f.outcomes.push({ tls: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    const c = new MqttConnection(resolvedFor(), { mqtt: f.lib });
    await c.start();
    expect(c.status).toMatchObject({ state: 'tls_error', reason: expect.stringMatching(/self-signed/) });
    await c.stop();
  });

  it('credential generation failures are auth_failed with the auth floor', async () => {
    const f = fakeMqtt();
    const src = refreshingSource({ kind: 'x', generate: async () => { throw Object.assign(new Error('secret missing'), { code: 'E_SECRET' }); } });
    const c = new MqttConnection(resolvedFor({ credentialSource: src }), { mqtt: f.lib });
    await c.start();
    expect(c.status).toMatchObject({ state: 'auth_failed', reason: 'credentials: secret missing' });
    expect(c.stats().nextAttemptAt - Date.now()).toBe(30000);
    expect(f.created[0].attempts).toHaveLength(0);
    await c.stop();
  });

  it('proactively refreshes at 80% of the TTL: new password on client.options, DISCONNECT, immediate reconnect', async () => {
    const f = fakeMqtt();
    let n = 0;
    const src = refreshingSource({ kind: 'sas', minLeadMs: 0, generate: async (now) => ({ username: 'u', password: `tok${++n}`, expiresAt: now + 100_000 }) });
    const c = new MqttConnection(resolvedFor({ credentialSource: src }), { mqtt: f.lib });
    const events = [];
    c.on('disconnect', (d) => events.push(d.kind));
    await c.start();
    const client = f.created[0];
    expect(client.attempts[0].password).toBe('tok1');
    expect(c.status.credentialExpiresAt).toBe(Date.now() + 100_000);
    await vi.advanceTimersByTimeAsync(79_999);
    expect(client.attempts).toHaveLength(1);
    const stream = client.stream;
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(stream.ended).toEqual(Buffer.from([0xe0, 0x00])); // DISCONNECT, so the Will is not fired
    expect(client.attempts).toHaveLength(2);
    expect(client.attempts[1].password).toBe('tok2');
    expect(events).toEqual(['refresh']);
    expect(c.stats().state).toBe('connected');
    // and again at 80% of the new token
    await vi.advanceTimersByTimeAsync(80_000);
    await settle();
    expect(client.attempts.map((a) => a.password)).toEqual(['tok1', 'tok2', 'tok3']);
    await c.stop();
  });

  it('a failed proactive refresh keeps the live connection and retries', async () => {
    const f = fakeMqtt();
    let n = 0;
    const src = refreshingSource({ kind: 'jwt', minLeadMs: 0, generate: async (now) => { n++; if (n === 2) throw new Error('key unreadable'); return { password: `t${n}`, expiresAt: now + 100_000 }; } });
    const c = new MqttConnection(resolvedFor({ credentialSource: src }), { mqtt: f.lib });
    await c.start();
    await vi.advanceTimersByTimeAsync(80_000);
    await settle();
    expect(f.created[0].attempts).toHaveLength(1);
    expect(c.stats().state).toBe('connected');
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(f.created[0].attempts.map((a) => a.password)).toEqual(['t1', 't3']);
    await c.stop();
  });

  it('applies setWill on the next connect, mapped through the topic mapper', async () => {
    const f = fakeMqtt();
    const r = resolvedFor({ topicMapper: tp.azureIotHubMapper({ deviceId: 'd' }), constraints: { ...resolvedFor().constraints, maxQos: 1, retain: 'forbidden' } });
    const c = new MqttConnection(r, { mqtt: f.lib });
    await c.start();
    expect(f.created[0].attempts[0].will).toBeUndefined();
    c.setWill({ topic: 'spBv1.0/G/NDEATH/N', payload: Buffer.from('x'), qos: 2, retain: true });
    expect(f.created[0].options.will).toBeUndefined(); // not until reconnect
    await c.reconnect('will changed');
    await settle();
    const w = f.created[0].attempts[1].will;
    expect(w).toMatchObject({ topic: expect.stringMatching(/^devices\/d\/messages\/events\/topic=spBv1.0%2FG%2FNDEATH%2FN/), qos: 1, retain: false });
    await c.stop();
  });

  it('tracks subscriptions, sends them when connected and restores them after a reconnect without session', async () => {
    const f = fakeMqtt();
    f.outcomes.push('ok', 'ok', { ok: true, sessionPresent: true });
    const c = new MqttConnection(resolvedFor({ mqttOptions: { protocolVersion: 4, clientId: 'c', clean: false } }), { mqtt: f.lib });
    const pending = await c.subscribe([{ filter: 'a/#', qos: 1 }]); // before start: recorded only
    expect(pending).toEqual([{ filter: 'a/#', qos: 1, pending: true }]);
    await c.start();
    await settle();
    const client = f.created[0];
    expect(client.subscribed).toEqual([{ 'a/#': { qos: 1 } }]);
    expect(await c.subscribe(['b'])).toEqual([{ filter: 'a/#', qos: 1 }, { filter: 'b', qos: 0 }]);
    client.stream.destroy();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(client.subscribed.slice(2)).toEqual([{ 'a/#': { qos: 1 }, b: { qos: 0 } }]);
    // session present: nothing to resubscribe
    client.stream.destroy();
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(client.subscribed).toHaveLength(3);
    await c.unsubscribe('b');
    expect(client.unsubscribed).toEqual([['b']]);
    expect(c.stats().subscriptions).toEqual(['a/#']);
    await c.stop();
  });

  it('rejects refused subscriptions and does not keep them', async () => {
    const f = fakeMqtt();
    const c = new MqttConnection(resolvedFor(), { mqtt: f.lib });
    await c.start();
    f.created[0].grant = (t, q) => (t === 'denied' ? 128 : q);
    await expect(c.subscribe(['denied'])).rejects.toMatchObject({ code: 'E_SUBSCRIBE' });
    expect(c.stats().subscriptions).toEqual([]);
    await c.stop();
  });

  it('enforces topic policy and subscription limits before subscribing', async () => {
    const f = fakeMqtt();
    const r = resolvedFor({ topicMapper: tp.azureIotHubMapper({ deviceId: 'd' }) });
    const c = new MqttConnection(r, { mqtt: f.lib });
    await c.start();
    await expect(c.subscribe(['$iothub/#'])).rejects.toMatchObject({ code: 'E_TOPIC_POLICY' });
    expect(await c.subscribe(['udmi/+/config', 'other/#'])).toEqual([{ filter: 'devices/d/messages/devicebound/#', qos: 0 }]);
    await c.stop();
  });

  it('IoT Hub inbound: un-maps the topic and filters against logical subscriptions', async () => {
    const f = fakeMqtt();
    const c = new MqttConnection(resolvedFor({ topicMapper: tp.azureIotHubMapper({ deviceId: 'd' }) }), { mqtt: f.lib });
    const got = [];
    c.on('message', (t, p, pkt) => got.push([t, p.toString(), pkt.rawTopic]));
    await c.start();
    await c.subscribe(['udmi/+/config']);
    const client = f.created[0];
    client.emit('message', 'devices/d/messages/devicebound/topic=udmi%2Fdev1%2Fconfig', Buffer.from('{}'), {});
    client.emit('message', 'devices/d/messages/devicebound/topic=other%2Fthing', Buffer.from('x'), {});
    expect(got).toEqual([['udmi/dev1/config', '{}', 'devices/d/messages/devicebound/topic=udmi%2Fdev1%2Fconfig']]);
    expect(c.stats().received).toBe(2);
    await c.stop();
  });

  it('limits in-flight publishes and refuses oversize payloads / disallowed QoS', async () => {
    const f = fakeMqtt();
    const r = resolvedFor({ publish: { qos: 1, retain: false, maxInflight: 2, maxPayloadBytes: 10 }, constraints: { ...resolvedFor().constraints, maxQos: 1, retain: 'forbidden' } });
    const c = new MqttConnection(r, { mqtt: f.lib });
    await c.start();
    const client = f.created[0];
    client.autoAck = false;
    const ps = [c.publish('a', 'x'), c.publish('b', 'x'), c.publish('c', 'x', { retain: true })];
    await settle();
    expect(client.published.map((p) => p.topic)).toEqual(['a', 'b']);
    expect(c.stats()).toMatchObject({ inflight: 2, queued: 1 });
    client.pendingPub.shift()(null);
    await settle();
    expect(client.published.map((p) => p.topic)).toEqual(['a', 'b', 'c']);
    expect(client.published[2].opts.retain).toBe(false); // retain forbidden -> stripped
    client.pendingPub.splice(0).forEach((cb) => cb(null));
    await Promise.all(ps);
    expect(c.stats().sent).toBe(3);
    await expect(c.publish('a', Buffer.alloc(11))).rejects.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
    await expect(c.publish('a', 'x', { qos: 2 })).rejects.toMatchObject({ code: 'E_CONSTRAINT' });
    await expect(c.publish('a/#', 'x')).rejects.toMatchObject({ code: 'E_TOPIC_POLICY' });
    await c.stop();
  });

  it('injects fresh credentials in the reconnect handler', async () => {
    const f = fakeMqtt();
    f.outcomes.push('ok', { error: 'ECONNRESET' }, 'ok');
    let n = 0;
    const src = refreshingSource({ kind: 'x', alwaysRegenerate: true, generate: async () => ({ username: 'u', password: `p${++n}`, authenticationData: Buffer.from(`d${n}`) }) });
    const c = new MqttConnection(resolvedFor({ credentialSource: src }), { mqtt: f.lib });
    await c.start();
    const client = f.created[0];
    client.stream.destroy();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(client.attempts.map((a) => a.password)).toEqual(['p1', 'p2', 'p3']);
    expect(client.attempts[2].authenticationData).toEqual(Buffer.from('d3'));
    await c.stop();
  });
});
