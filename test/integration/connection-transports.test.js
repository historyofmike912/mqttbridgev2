/**
 * MqttConnection + testConnection against in-process aedes over tcp, TLS, mTLS, ws and wss,
 * including TLS failure modes (self-signed / wrong CA, expired, hostname mismatch).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import conn from '../../lib/connection/index.js';
import { startBroker, ensureCerts, hasOpenssl, waitFor, quietLog } from './connection-helpers.js';

const { resolveConnection, MqttConnection, testConnection } = conn;
const d = hasOpenssl() ? describe : describe.skip;

let certs;
const cleanup = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

beforeAll(() => {
  if (hasOpenssl()) certs = ensureCerts();
});

async function broker(o) {
  const b = await startBroker({ certs, ...o });
  cleanup.push(() => b.close());
  return b;
}

async function connect(profile, opts = {}) {
  const r = await resolveConnection({ id: 'it', provider: 'generic', host: '127.0.0.1', ...profile }, { log: quietLog, ...opts });
  const c = new MqttConnection(r, { log: quietLog });
  cleanup.push(() => c.stop());
  await c.start();
  return c;
}

async function loopback(c, topic = 'nf/test/loop') {
  const got = new Promise((resolve) => c.once('message', (t, p) => resolve([t, p.toString()])));
  await c.subscribe([{ filter: topic, qos: 1 }]);
  await c.publish(topic, Buffer.from('hello'), { qos: 1 });
  return got;
}

d('transports', () => {
  it('plain tcp', async () => {
    const b = await broker({ transport: 'tcp' });
    const c = await connect({ transport: 'tcp', port: b.port });
    expect(c.status.state).toBe('connected');
    expect(await loopback(c)).toEqual(['nf/test/loop', 'hello']);
    expect(c.stats()).toMatchObject({ sent: 1, received: 1, state: 'connected' });
  });

  it('TLS verified against our CA (IP SAN 127.0.0.1 and DNS SAN localhost)', async () => {
    const b = await broker({ transport: 'tls' });
    const c = await connect({ transport: 'tls', port: b.port, tls: { ca: certs.ca.cert } });
    expect(await loopback(c)).toEqual(['nf/test/loop', 'hello']);
    const c2 = await connect({ host: 'localhost', transport: 'tls', port: b.port, tls: { ca: certs.ca.cert } });
    expect(c2.status.state).toBe('connected');
  });

  it('mutual TLS with a client certificate', async () => {
    const b = await broker({ transport: 'mtls' });
    const c = await connect({ transport: 'tls', port: b.port, authMode: 'x509', tls: { ca: certs.ca.cert, cert: certs.client.cert, key: certs.client.key } });
    expect(await loopback(c)).toEqual(['nf/test/loop', 'hello']);
  });

  it('WebSocket (ws) and WebSocket over TLS (wss)', async () => {
    const b = await broker({ transport: 'ws', wsPath: '/mqtt' });
    const c = await connect({ transport: 'ws', port: b.port });
    expect(await loopback(c)).toEqual(['nf/test/loop', 'hello']);
    expect(b.events.upgrades).toEqual(['/mqtt']);
    const bs = await broker({ transport: 'wss', wsPath: '/custom' });
    const cs = await connect({ transport: 'wss', port: bs.port, path: '/custom', tls: { ca: certs.ca.cert } });
    expect(await loopback(cs)).toEqual(['nf/test/loop', 'hello']);
  });

  it('untrusted server certificate -> tls_error (and insecureSkipVerify connects)', async () => {
    const b = await broker({ transport: 'tls', serverCert: certs.wrongcaServer });
    const c = await connect({ transport: 'tls', port: b.port, tls: { ca: certs.ca.cert } });
    expect(c.status.state).toBe('tls_error');
    expect(c.status.reason).toMatch(/not trusted|could not be verified|self-signed|issuer/i);
    const ok = await connect({ transport: 'tls', port: b.port, tls: { insecureSkipVerify: true } });
    expect(ok.status.state).toBe('connected');
  });

  it('expired and hostname-mismatched certificates -> tls_error with reasons', async () => {
    const e = await broker({ transport: 'tls', serverCert: certs.expired });
    const ce = await connect({ transport: 'tls', port: e.port, tls: { ca: certs.ca.cert } });
    expect(ce.status).toMatchObject({ state: 'tls_error', reason: expect.stringMatching(/expired/) });
    const m = await broker({ transport: 'tls', serverCert: certs.mismatch });
    const cm = await connect({ host: 'localhost', transport: 'tls', port: m.port, tls: { ca: certs.ca.cert } });
    expect(cm.status).toMatchObject({ state: 'tls_error', reason: expect.stringMatching(/hostname mismatch/) });
  });

  it('bad password -> auth_failed with the auth backoff floor', async () => {
    const b = await broker({ transport: 'tcp', authenticate: (cl, u, p, cb) => cb(null, u === 'nf' && String(p) === 'good') });
    const c = await connect({ transport: 'tcp', port: b.port, username: 'nf', password: 'bad', reconnect: { authFailureDelayMs: 45000 } });
    expect(c.status).toMatchObject({ state: 'auth_failed', reason: expect.stringMatching(/not authorized/) });
    expect(c.stats().nextAttemptAt - Date.now()).toBeGreaterThan(44000);
  });
});

d('testConnection', () => {
  it('passes every stage against a healthy TLS broker', async () => {
    const b = await broker({ transport: 'tls' });
    const r = await testConnection({ id: 't', provider: 'generic', host: 'localhost', port: b.port, transport: 'tls', tls: { ca: certs.ca.cert } }, { timeoutMs: 3000 });
    expect(r.ok).toBe(true);
    expect(r.stages.map((s) => s.stage)).toEqual(['dns', 'tcp', 'tls', 'connack', 'suback', 'echo']);
    expect(r.stages.every((s) => s.ok && typeof s.ms === 'number')).toBe(true);
    expect(r.stages[2].detail).toMatch(/TLSv1\.[23].*CN=localhost/);
    expect(r.stages[5].detail).toMatch(/round trip/);
  });

  it('dns failure', async () => {
    const r = await testConnection({ id: 't', provider: 'generic', host: 'does-not-exist.invalid', transport: 'tcp' }, { timeoutMs: 3000 });
    expect(r.ok).toBe(false);
    expect(r.stages).toHaveLength(1);
    expect(r.stages[0]).toMatchObject({ stage: 'dns', ok: false, detail: expect.stringMatching(/not found|DNS/) });
  });

  it('tcp refused', async () => {
    const b = await broker({ transport: 'tcp' });
    const port = b.port;
    await b.close();
    cleanup.pop();
    const r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port, transport: 'tcp' }, { timeoutMs: 3000 });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'tcp', ok: false, detail: expect.stringMatching(/refused/) });
  });

  it('tls: self-signed / unknown CA, expired, mismatch', async () => {
    const w = await broker({ transport: 'tls', serverCert: certs.wrongcaServer });
    let r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: w.port, transport: 'tls', tls: { ca: certs.ca.cert } });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'tls', ok: false });
    expect(r.stages.at(-1).detail).toMatch(/CA|self-signed|issuer/);
    const e = await broker({ transport: 'tls', serverCert: certs.expired });
    r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: e.port, transport: 'tls', tls: { ca: certs.ca.cert } });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'tls', ok: false, detail: expect.stringMatching(/expired/) });
    const m = await broker({ transport: 'tls', serverCert: certs.mismatch });
    r = await testConnection({ id: 't', provider: 'generic', host: 'localhost', port: m.port, transport: 'tls', tls: { ca: certs.ca.cert } });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'tls', ok: false, detail: expect.stringMatching(/does not match the host name/) });
    // a plain-MQTT port probed with TLS
    const p = await broker({ transport: 'tcp' });
    r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: p.port, transport: 'tls', tls: { ca: certs.ca.cert } });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'tls', ok: false });
  });

  it('mTLS without a client certificate fails at the TLS or CONNACK stage', async () => {
    const b = await broker({ transport: 'mtls' });
    const r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: b.port, transport: 'tls', tls: { ca: certs.ca.cert } }, { timeoutMs: 3000 });
    expect(r.ok).toBe(false);
    expect(['tls', 'connack']).toContain(r.stages.at(-1).stage);
  });

  it('connack: bad credentials are explained', async () => {
    const b = await broker({ transport: 'tcp', authenticate: (cl, u, p, cb) => cb(Object.assign(new Error('no'), { returnCode: 4 }), false) });
    const r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: b.port, transport: 'tcp', username: 'x', password: 'y' }, { timeoutMs: 3000 });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'connack', ok: false, detail: expect.stringMatching(/bad username or password/) });
  });

  it('suback refused and echo not delivered', async () => {
    const b = await broker({ transport: 'tcp', authorizeSubscribe: (cl, sub, cb) => cb(new Error('denied')) });
    let r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: b.port, transport: 'tcp' }, { timeoutMs: 3000 });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'suback', ok: false, detail: expect.stringMatching(/closed the connection when we subscribed/) });
    const bn = await broker({ transport: 'tcp', authorizeSubscribe: (cl, sub, cb) => cb(null, null) }); // negative SUBACK
    r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: bn.port, transport: 'tcp' }, { timeoutMs: 3000 });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'suback', ok: false, detail: expect.stringMatching(/refused/) });
    const b2 = await broker({ transport: 'tcp' });
    b2.aedes.authorizeForward = () => null; // broker drops every forwarded message
    r = await testConnection({ id: 't', provider: 'generic', host: '127.0.0.1', port: b2.port, transport: 'tcp' }, { timeoutMs: 1500 });
    expect(r.stages.at(-1)).toMatchObject({ stage: 'echo', ok: false, detail: expect.stringMatching(/did not come back/) });
  });

  it('reports schema errors without stages', async () => {
    const r = await testConnection({ id: 't', provider: 'generic', port: 99999 });
    expect(r).toMatchObject({ ok: false, stages: [] });
    expect(r.error).toMatch(/port/);
  });
});

d('resubscribe', () => {
  it('subscriptions survive a broker-side kick (clean session)', async () => {
    const b = await broker({ transport: 'tcp' });
    const c = await connect({ transport: 'tcp', port: b.port, clientId: 'sub-1', reconnect: { initialDelayMs: 50, jitter: 0 } });
    await c.subscribe([{ filter: 'k/#', qos: 1 }]);
    b.client('sub-1').close();
    await waitFor(() => c.stats().reconnects >= 1 && c.status.state === 'connected', { what: 'reconnect' });
    await waitFor(() => b.aedes.clients['sub-1'] && Object.keys(b.aedes.clients['sub-1'].subscriptions || {}).length > 0, { what: 'resubscribe' });
    const got = new Promise((resolve) => c.once('message', (t) => resolve(t)));
    await new Promise((r) => b.aedes.publish({ topic: 'k/after', payload: Buffer.from('x'), qos: 1, retain: false, cmd: 'publish', dup: false }, r));
    expect(await got).toBe('k/after');
  });
});
