/**
 * Azure IoT Hub contract fake on aedes:
 *  - authenticate: clientId/username format, SAS signature + resource + expiry
 *  - kicks the client when its token expires (like IoT Hub does)
 *  - authorizePublish: only devices/{id}/messages/events/…, no QoS 2, no retain
 *  - authorizeSubscribe: only devicebound/# and the $iothub wildcards
 * Proves the preset's mapping and the proactive SAS refresh (short TTL).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import mqtt from 'mqtt';
import conn from '../../lib/connection/index.js';
import sas from '../../lib/connection/credentials/sas.js';
import tp from '../../lib/connection/topic-policy.js';
import { startBroker, ensureCerts, hasOpenssl, waitFor, quietLog } from './connection-helpers.js';

const { resolveConnection, MqttConnection, testConnection, withEndpoint } = conn;
const d = hasOpenssl() ? describe : describe.skip;
const HUB = 'nf-test-hub.azure-devices.net';
const KEY = 'c2VjcmV0LWtleS1mb3ItdGVzdGluZy0xMjM0NTY3ODkw';

let certs;
const cleanup = [];
beforeAll(() => {
  if (hasOpenssl()) certs = ensureCerts();
});
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

/** IoT Hub behaviour, enough to hold the preset to the contract. */
function iotHubFake(devices) {
  const log = { auth: [], rejectedAuth: [], kicks: [], rejectedPublish: [], rejectedSubscribe: [], events: [] };
  const timers = new Map();
  const parseId = (clientId) => {
    const [deviceId, moduleId] = String(clientId).split('/');
    return { deviceId, moduleId };
  };
  const fake = {
    log,
    authenticate(client, username, password, cb) {
      const { deviceId, moduleId } = parseId(client.id);
      const dev = devices[client.id];
      const fail = (why, rc = 5) => {
        log.rejectedAuth.push({ clientId: client.id, why });
        cb(Object.assign(new Error(why), { returnCode: rc }), false);
      };
      if (!dev) return fail('unknown device');
      const expectedUser = `${HUB}/${deviceId}/${moduleId ? `${moduleId}/` : ''}?api-version=2021-04-12`;
      if (username !== expectedUser) return fail(`bad username ${username}`);
      const token = password ? password.toString() : '';
      const v = sas.verifySas(token, dev.key, { resourceUri: sas.sasResourceUri(HUB, deviceId, moduleId) });
      if (!v.ok) return fail(`sas ${v.reason}`);
      log.auth.push({ clientId: client.id, token, expiresAt: v.expiresAt, at: Date.now() });
      // IoT Hub disconnects a client whose SAS token expires
      const t = setTimeout(() => {
        log.kicks.push({ clientId: client.id, at: Date.now() });
        client.close();
      }, Math.max(0, v.expiresAt - Date.now()));
      timers.set(client, t);
      client.conn.on('close', () => clearTimeout(timers.get(client)));
      cb(null, true);
    },
    authorizePublish(client, packet, cb) {
      const { deviceId, moduleId } = parseId(client.id);
      const prefix = `devices/${deviceId}${moduleId ? `/modules/${moduleId}` : ''}/messages/events/`;
      let why = null;
      if (packet.qos === 2) why = 'QoS 2 not supported';
      else if (packet.retain) why = 'retain not supported';
      else if (!packet.topic.startsWith(prefix)) why = `topic not allowed: ${packet.topic}`;
      if (why) {
        log.rejectedPublish.push({ clientId: client.id, topic: packet.topic, why });
        return cb(new Error(why)); // aedes closes the connection, as IoT Hub does
      }
      const bag = tp.decodePropertyBag(packet.topic.slice(prefix.length));
      log.events.push({ clientId: client.id, bag, payload: packet.payload.toString(), qos: packet.qos });
      cb(null);
    },
    authorizeSubscribe(client, sub, cb) {
      const { deviceId, moduleId } = parseId(client.id);
      const allowed = [`devices/${deviceId}${moduleId ? `/modules/${moduleId}` : ''}/messages/devicebound/#`, '$iothub/twin/res/#', '$iothub/methods/POST/#', '$iothub/twin/PATCH/properties/desired/#'];
      if (!allowed.includes(sub.topic) || sub.qos > 1) {
        log.rejectedSubscribe.push(sub.topic);
        return cb(null, null);
      }
      cb(null, sub);
    },
  };
  return fake;
}

async function hub(devices, transport = 'tls') {
  const fake = iotHubFake(devices);
  const b = await startBroker({
    certs,
    transport,
    wsPath: transport === 'wss' ? '/$iothub/websocket' : undefined,
    authenticate: fake.authenticate,
    authorizePublish: fake.authorizePublish,
    authorizeSubscribe: fake.authorizeSubscribe,
  });
  cleanup.push(() => b.close());
  return { b, fake };
}

async function iothubConn(b, cs, extra = {}, { skipValidation = false } = {}) {
  const r = await resolveConnection({
    id: 'hub', provider: 'azure-iot-hub', tls: { ca: certs.ca.cert },
    azureIotHub: { connectionString: cs, ...(extra.azureIotHub || {}) },
    ...extra.profile,
  }, { log: quietLog, skipValidation });
  // the preset locks the port (8883/443); point it at the in-process broker
  const rr = withEndpoint(r, { port: b.port });
  const c = new MqttConnection(rr, { log: quietLog });
  cleanup.push(() => c.stop());
  return { c, r: rr };
}

d('Azure IoT Hub contract', () => {
  it('device identity: SAS auth, logical topic in the property bag, C2D un-mapped', async () => {
    const { b, fake } = await hub({ 'nf-edge-01': { key: KEY } });
    const { c } = await iothubConn(b, `HostName=${HUB};DeviceId=nf-edge-01;SharedAccessKey=${KEY};GatewayHostName=localhost`);
    await c.start();
    expect(c.status.state).toBe('connected');
    expect(fake.log.auth).toHaveLength(1);
    await c.publish('udmi/HV/ahu-1/events/pointset', Buffer.from('{"v":1}'), { qos: 1 });
    expect(fake.log.events).toEqual([{ clientId: 'nf-edge-01', bag: { topic: 'udmi/HV/ahu-1/events/pointset', '$.ct': 'application/json', '$.ce': 'utf-8' }, payload: '{"v":1}', qos: 1 }]);

    const got = [];
    c.on('message', (t, p, pkt) => got.push({ t, p: p.toString(), raw: pkt.rawTopic }));
    expect(await c.subscribe([{ filter: 'udmi/HV/+/config', qos: 1 }, { filter: 'udmi/HV/+/commands/#', qos: 1 }])).toEqual([{ filter: 'devices/nf-edge-01/messages/devicebound/#', qos: 1 }]);
    const c2d = (props) => new Promise((r) => b.aedes.publish({ cmd: 'publish', topic: `devices/nf-edge-01/messages/devicebound/${props}`, payload: Buffer.from('cfg'), qos: 1, retain: false, dup: false }, r));
    await c2d('%24.mid=1&%24.to=%2Fdevices%2Fnf-edge-01%2Fmessages%2Fdevicebound&topic=udmi%2FHV%2Fahu-1%2Fconfig');
    await c2d('topic=somewhere%2Felse');
    await waitFor(() => got.length >= 1, { what: 'C2D message' });
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toEqual([{ t: 'udmi/HV/ahu-1/config', p: 'cfg', raw: 'devices/nf-edge-01/messages/devicebound/%24.mid=1&%24.to=%2Fdevices%2Fnf-edge-01%2Fmessages%2Fdevicebound&topic=udmi%2FHV%2Fahu-1%2Fconfig' }]);
    expect(fake.log.rejectedPublish).toEqual([]);
    expect(fake.log.rejectedSubscribe).toEqual([]);
  });

  it('module identity over wss (/$iothub/websocket)', async () => {
    const { b, fake } = await hub({ 'nf-edge-01/bridge': { key: KEY } }, 'wss');
    const { c, r } = await iothubConn(b, `HostName=${HUB};DeviceId=nf-edge-01;ModuleId=bridge;SharedAccessKey=${KEY};GatewayHostName=localhost`, { azureIotHub: { transport: 'wss' } });
    expect(r.url).toBe(`wss://localhost:${b.port}/$iothub/websocket`);
    await c.start();
    expect(c.status.state).toBe('connected');
    await c.publish('a/b', 'x');
    expect(fake.log.events[0].bag.topic).toBe('a/b');
    expect(b.events.upgrades).toEqual(['/$iothub/websocket']);
  });

  it('refuses QoS 2, wildcard subscribes and over-size payloads before they reach the hub', async () => {
    const { b, fake } = await hub({ dev: { key: KEY } });
    const { c } = await iothubConn(b, `HostName=${HUB};DeviceId=dev;SharedAccessKey=${KEY};GatewayHostName=localhost`);
    await c.start();
    await expect(c.publish('x', 'y', { qos: 2 })).rejects.toMatchObject({ code: 'E_CONSTRAINT' });
    await expect(c.subscribe(['devices/dev/messages/devicebound/+'])).rejects.toMatchObject({ code: 'E_TOPIC_POLICY' });
    await expect(c.publish('x', Buffer.alloc(256 * 1024 + 1))).rejects.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
    await c.publish('x', 'y', { retain: true }); // retain stripped, not rejected by the hub
    expect(fake.log.rejectedPublish).toEqual([]);
    expect(c.status.state).toBe('connected');
  });

  it('the fake enforces the contract: bad key, bad username, QoS 2, foreign topic, wildcard subscribe, token expiry kick', async () => {
    const { b, fake } = await hub({ dev: { key: KEY } });
    const url = `mqtts://localhost:${b.port}`;
    const good = () => sas.generateSas({ resourceUri: `${HUB}/devices/dev`, key: KEY, expiry: Math.floor(Date.now() / 1000) + 2 });
    const raw = (o) => {
      const cl = mqtt.connect(url, { ca: certs.ca.cert, clientId: 'dev', protocolVersion: 4, reconnectPeriod: 0, username: `${HUB}/dev/?api-version=2021-04-12`, ...o });
      cleanup.push(() => cl.end(true));
      return cl;
    };
    const outcome = (cl) => new Promise((res) => { cl.once('connect', () => res('connected')); cl.once('error', (e) => res(e.code)); });

    expect(await outcome(raw({ password: sas.generateSas({ resourceUri: `${HUB}/devices/dev`, key: 'AAAA', expiry: 9999999999 }) }))).toBe(5);
    expect(await outcome(raw({ password: good(), username: `${HUB}/dev` }))).toBe(5);
    expect(await outcome(raw({ password: sas.generateSas({ resourceUri: `${HUB}/devices/dev`, key: KEY, expiry: 1 }) }))).toBe(5);
    expect(fake.log.rejectedAuth.map((r) => r.why)).toEqual(['sas bad signature', `bad username ${HUB}/dev`, 'sas expired']);

    const q2 = raw({ password: good() });
    expect(await outcome(q2)).toBe('connected');
    const closed = new Promise((r) => q2.once('close', r));
    q2.publish('devices/dev/messages/events/a=1', 'x', { qos: 2 });
    await closed;
    expect(fake.log.rejectedPublish.at(-1).why).toBe('QoS 2 not supported');

    const foreign = raw({ password: good() });
    expect(await outcome(foreign)).toBe('connected');
    const fc = new Promise((r) => foreign.once('close', r));
    foreign.publish('spBv1.0/G/NDATA/N', 'x', { qos: 1 });
    await fc;
    expect(fake.log.rejectedPublish.at(-1).why).toMatch(/topic not allowed/);

    const sub = raw({ password: good() });
    expect(await outcome(sub)).toBe('connected');
    await expect(sub.subscribeAsync('devices/dev/messages/devicebound/+')).rejects.toThrow(/Subscribe error/);

    const kicked = raw({ password: good() });
    expect(await outcome(kicked)).toBe('connected');
    await new Promise((r) => kicked.once('close', r));
    expect(fake.log.kicks.length).toBeGreaterThanOrEqual(1);
  });

  it('proactive SAS refresh reconnects before the hub kicks us (short TTL)', async () => {
    const { b, fake } = await hub({ dev: { key: KEY } });
    const { c } = await iothubConn(
      b,
      `HostName=${HUB};DeviceId=dev;SharedAccessKey=${KEY};GatewayHostName=localhost`,
      { azureIotHub: { sasTtlSec: 3 }, profile: { reconnect: { refreshRatio: 0.5 } } },
      { skipValidation: true }, // sasTtlSec minimum is 60 in the schema
    );
    const statuses = [];
    c.on('status', (s) => statuses.push(s.state));
    await c.start();
    await c.subscribe(['cfg/#']);
    // ~1.5 s per token: expect at least 3 sessions within 4 s and never a kick
    await waitFor(() => fake.log.auth.length >= 3, { timeout: 6000, what: 'three SAS sessions' });
    await waitFor(() => c.status.state === 'connected', { what: 'connected' });
    expect(fake.log.kicks).toEqual([]);
    expect(fake.log.rejectedAuth).toEqual([]);
    const tokens = fake.log.auth.map((a) => a.token);
    expect(new Set(tokens).size).toBe(tokens.length);
    for (let i = 1; i < fake.log.auth.length; i++) {
      // each reconnect happened before the previous token expired
      expect(fake.log.auth[i].at).toBeLessThan(fake.log.auth[i - 1].expiresAt);
    }
    expect(statuses).not.toContain('auth_failed');
    // still usable after refreshes, and subscriptions were restored
    await c.publish('after/refresh', 'ok');
    expect(fake.log.events.at(-1).bag.topic).toBe('after/refresh');
    expect(Object.keys(b.aedes.clients.dev.subscriptions)).toEqual(['devices/dev/messages/devicebound/#']);
  }, 15000);

  it('testConnection: stages up to suback, echo skipped (IoT Hub has no loopback)', async () => {
    const { b } = await hub({ dev: { key: KEY } });
    const profile = { id: 'hub', provider: 'azure-iot-hub', tls: { ca: certs.ca.cert }, azureIotHub: { connectionString: `HostName=${HUB};DeviceId=dev;SharedAccessKey=${KEY};GatewayHostName=localhost` } };
    const r = await testConnection(profile, { endpoint: { port: b.port }, timeoutMs: 3000 });
    expect(r.ok).toBe(true);
    expect(r.stages.map((s) => [s.stage, s.ok, !!s.skipped])).toEqual([['dns', true, false], ['tcp', true, false], ['tls', true, false], ['connack', true, false], ['suback', true, false], ['echo', true, true]]);
    expect(r.stages[3].detail).toMatch(/as client 'dev'; credentials valid until/);
    expect(r.stages[4].detail).toMatch(/devices\/dev\/messages\/devicebound\/#/);
    // wrong key -> CONNACK not authorized, explained
    const bad = { ...profile, azureIotHub: { connectionString: `HostName=${HUB};DeviceId=dev;SharedAccessKey=AAAA;GatewayHostName=localhost` } };
    const r2 = await testConnection(bad, { endpoint: { port: b.port }, timeoutMs: 3000 });
    expect(r2.stages.at(-1)).toMatchObject({ stage: 'connack', ok: false, detail: expect.stringMatching(/not authorized/) });
  });
});
