/**
 * Reconnect behaviour against real sockets:
 *  - QoS 1 messages in flight when the socket dies are redelivered after reconnect
 *  - backoff timing (manual clock): network failures, auth floor, reset after success
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import conn from '../../lib/connection/index.js';
import { startBroker, waitFor, quietLog } from './connection-helpers.js';

const require = createRequire(import.meta.url);
const { createManualClock } = require('../../lib/clock.js');
const { resolveConnection, MqttConnection } = conn;

const cleanup = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

async function broker(o) {
  const b = await startBroker(o);
  cleanup.push(() => b.close().catch(() => {}));
  return b;
}

async function make(profile, opts = {}) {
  const r = await resolveConnection({ id: 'rc', provider: 'generic', host: '127.0.0.1', transport: 'tcp', ...profile }, { log: quietLog });
  const c = new MqttConnection(r, { log: quietLog, ...opts });
  cleanup.push(() => c.stop());
  return c;
}

function serverSubscribe(b, topic) {
  const got = [];
  return new Promise((resolve) => {
    b.aedes.subscribe(topic, (packet, cb) => {
      got.push(packet.payload.toString());
      cb();
    }, () => resolve(got));
  });
}

describe('QoS 1 across reconnects', () => {
  for (const clean of [false, true]) {
    it(`a message whose PUBACK never arrived is redelivered after the socket is killed (clean=${clean})`, async () => {
      let killed = 0;
      const seen = [];
      const b = await broker({
        authorizePublish(client, packet, cb) {
          seen.push({ payload: packet.payload.toString(), dup: !!packet.dup });
          if (packet.payload.toString() === 'm3' && killed === 0) {
            killed++;
            client.conn.destroy(); // die mid-flight: broker never acks m3
            return;
          }
          cb(null);
        },
      });
      const got = await serverSubscribe(b, 'q/#');
      const c = await make({ port: b.port, clientId: `pub-${clean}`, clean, reconnect: { initialDelayMs: 50, jitter: 0 } });
      await c.start();
      const results = await Promise.all([1, 2, 3, 4, 5].map((i) => c.publish(`q/${i}`, `m${i}`, { qos: 1 })));
      expect(results).toHaveLength(5);
      expect(killed).toBe(1);
      expect(c.stats().reconnects).toBeGreaterThanOrEqual(1);
      await waitFor(() => got.length >= 5, { what: 'all messages delivered' });
      expect([...new Set(got)].sort()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
      // m3 reached the broker twice: once on the killed socket, once resent from the kept outgoing store
      expect(seen.filter((s) => s.payload === 'm3')).toHaveLength(2);
      expect(c.stats().sent).toBe(5);
    });
  }

  it('publishes made while offline are queued and sent after reconnect', async () => {
    const b = await broker({});
    const got = await serverSubscribe(b, 'off/#');
    const c = await make({ port: b.port, clientId: 'offline', reconnect: { initialDelayMs: 200, jitter: 0 } });
    await c.start();
    b.client('offline').conn.destroy();
    await waitFor(() => c.status.state === 'reconnecting', { what: 'reconnecting' });
    const p = c.publish('off/1', 'late', { qos: 1 });
    await p;
    expect(got).toEqual(['late']);
    expect(c.status.state).toBe('connected');
  });
});

describe('backoff timing (manual clock, real sockets)', () => {
  it('network failures back off 100, 200, 400, 800, 800 ms; success resets', async () => {
    const tmp = await startBroker({});
    const port = tmp.port;
    await tmp.close();
    const clock = createManualClock(1_000_000);
    const c = await make({ port, reconnect: { initialDelayMs: 100, maxDelayMs: 800, multiplier: 2, jitter: 0 } }, { clock });
    await c.start(); // first attempt: ECONNREFUSED
    expect(c.status.state).toBe('reconnecting');
    expect(c.status.reason).toMatch(/refused/i);
    const delays = [];
    for (let i = 0; i < 5; i++) {
      const before = c.stats().reconnects;
      delays.push(c.stats().nextAttemptAt - clock.now());
      clock.advance(delays[i] - 1);
      expect(c.stats().reconnects).toBe(before); // not yet
      clock.advance(1);
      await waitFor(() => c.stats().reconnects > before, { what: `attempt ${i + 2}` });
    }
    expect(delays).toEqual([100, 200, 400, 800, 800]);

    // broker comes back on the same port: next attempt connects and the backoff resets
    const b = await startBroker({ port });
    cleanup.push(() => b.close());
    await new Promise((r) => b.server.close(r));
    await new Promise((r) => b.server.listen(port, '127.0.0.1', r));
    clock.advance(c.stats().nextAttemptAt - clock.now());
    await waitFor(() => c.status.state === 'connected', { what: 'connected' });
    b.client(c.resolved.mqttOptions.clientId).conn.destroy();
    await waitFor(() => c.status.state === 'reconnecting', { what: 'lost' });
    expect(c.stats().nextAttemptAt - clock.now()).toBe(100);
  });

  it('auth failures wait at least authFailureDelayMs', async () => {
    let allow = false;
    const b = await broker({ authenticate: (cl, u, p, cb) => cb(allow ? null : Object.assign(new Error('no'), { returnCode: 4 }), allow) });
    const clock = createManualClock(5_000_000);
    const c = await make({ port: b.port, username: 'u', password: 'p', reconnect: { initialDelayMs: 100, jitter: 0, authFailureDelayMs: 60000 } }, { clock });
    await c.start();
    expect(c.status).toMatchObject({ state: 'auth_failed', reason: expect.stringMatching(/bad username or password/) });
    expect(c.stats().nextAttemptAt - clock.now()).toBe(60000);
    clock.advance(59999);
    expect(b.events.connects).toHaveLength(0);
    allow = true;
    clock.advance(1);
    await waitFor(() => c.status.state === 'connected', { what: 'connected after auth fix' });
  });
});
