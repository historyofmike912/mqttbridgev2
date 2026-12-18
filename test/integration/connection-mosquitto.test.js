/**
 * MQTT 5 against a real Mosquitto 2 (testcontainers). Skipped when Docker is unavailable.
 * Covers what aedes 1.2 cannot: MQTT 5 CONNECT/PUBLISH properties, v5 CONNACK reason
 * codes, and persistent sessions (sessionPresent → no resubscribe needed).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import conn from '../../lib/connection/index.js';
import { waitFor, quietLog } from './connection-helpers.js';

const { resolveConnection, MqttConnection, testConnection } = conn;

function dockerAvailable() {
  if (process.env.SKIP_DOCKER_TESTS) return false;
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 10000 });
    return true;
  } catch (e) {
    return false;
  }
}

const d = dockerAvailable() ? describe : describe.skip;

d('Mosquitto 2 (MQTT 5)', () => {
  let container;
  let port;
  const conns = [];

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers');
    const conf = 'listener 1883\nallow_anonymous false\npassword_file /mosquitto/config/pw\npersistence false\n';
    container = await new GenericContainer('eclipse-mosquitto:2')
      .withExposedPorts(1883)
      .withCopyContentToContainer([{ content: conf, target: '/mosquitto/config/mosquitto.conf' }])
      .withCommand(['sh', '-c', 'mosquitto_passwd -b -c /mosquitto/config/pw nf secret && chown mosquitto:mosquitto /mosquitto/config/pw && chmod 0700 /mosquitto/config/pw && exec mosquitto -c /mosquitto/config/mosquitto.conf'])
      .withWaitStrategy(Wait.forLogMessage(/mosquitto version .* running/))
      .start();
    port = container.getMappedPort(1883);
  }, 120000);

  afterAll(async () => {
    for (const c of conns) await c.stop();
    if (container) await container.stop();
  });

  async function make(profile) {
    const r = await resolveConnection({ id: 'mq', provider: 'generic', host: container.getHost(), port, transport: 'tcp', protocolVersion: '5', username: 'nf', password: 'secret', ...profile }, { log: quietLog });
    const c = new MqttConnection(r, { log: quietLog });
    conns.push(c);
    await c.start();
    return c;
  }

  it('MQTT 5 publish properties round-trip', async () => {
    const c = await make({ clientId: 'v5-props', publish: { messageExpiryIntervalSec: 120 } });
    expect(c.status.state).toBe('connected');
    const got = new Promise((res) => c.once('message', (t, p, pkt) => res(pkt)));
    await c.subscribe([{ filter: 'v5/#', qos: 1 }]);
    await c.publish('v5/a', '{"x":1}', { qos: 1, contentType: 'application/json', properties: { userProperties: { site: 'hq' } } });
    const pkt = await got;
    expect(pkt.properties).toMatchObject({ contentType: 'application/json', userProperties: { site: 'hq' } });
    expect(pkt.properties.messageExpiryInterval).toBeGreaterThan(100);
  });

  it('bad password -> auth_failed with the v5 reason code text', async () => {
    const c = await make({ clientId: 'v5-bad', password: 'wrong' });
    expect(c.status).toMatchObject({ state: 'auth_failed', reason: expect.stringMatching(/Bad user name or password|Not authorized/) });
  });

  it('persistent session: sessionPresent on reconnect, subscriptions kept by the broker', async () => {
    const c = await make({ clientId: 'v5-session', clean: false, sessionExpirySec: 300, reconnect: { initialDelayMs: 100, jitter: 0 } });
    await c.subscribe([{ filter: 'sess/#', qos: 1 }]);
    const sessions = [];
    c.on('connect', (s) => sessions.push(s.sessionPresent));
    await c.reconnect('test');
    await waitFor(() => sessions.length >= 1, { what: 'reconnect' });
    expect(sessions[0]).toBe(true);
    const got = new Promise((res) => c.once('message', (t) => res(t)));
    const pub = await make({ clientId: 'v5-pub' });
    await pub.publish('sess/x', 'y', { qos: 1 });
    expect(await got).toBe('sess/x');
  });

  it('testConnection passes all stages with MQTT 5', async () => {
    const r = await testConnection({ id: 't', provider: 'generic', host: container.getHost(), port, transport: 'tcp', protocolVersion: '5', username: 'nf', password: 'secret' }, { timeoutMs: 5000 });
    expect(r.ok).toBe(true);
    expect(r.stages.map((s) => s.stage)).toEqual(['dns', 'tcp', 'connack', 'suback', 'echo']);
  });
});
