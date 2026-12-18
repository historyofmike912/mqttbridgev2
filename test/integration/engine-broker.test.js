/**
 * End-to-end engine test against a real (in-process aedes) broker:
 *
 *   real Engine (lib/engine) + real MqttConnection (lib/connection) + in-memory NF (lib/nf/fake)
 *   configured the way a site is: a temp app root with local/connections/*.json,
 *   local/integrations/*.json and local/protocols/*.yaml.
 *
 * Covers:
 *  - edge: fake NF points exported through protocols/examples/minimal.yaml (plus generic-json,
 *    udmi and ms-sdlt when they exist and validate), as seen by an MQTT subscriber;
 *  - host: telemetry published to the broker becomes NF point upserts and data;
 *  - writes: an inbound MQTT command becomes an NF command-service write with the policy's
 *    priority; an NF driver write POSTed to the engine's driver server becomes an MQTT publish;
 *  - reconnect: the broker restarts on the same port and the engine resumes in both directions.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { Aedes } from 'aedes';
import { waitFor, quietLog } from './connection-helpers.js';

const require = createRequire(import.meta.url);
const mqtt = require('mqtt');
const YAML = require('yaml');
const { Engine } = require('../../lib/engine');
const { ProtocolRegistry } = require('../../lib/protocol');
const behaviors = require('../../lib/behaviors');
const nfFake = require('../../lib/nf/fake');

const REPO = path.resolve(__dirname, '../..');

// ------------------------------------------------------------------ helpers

/** aedes on a fixed (or ephemeral) port, restartable on the same port. */
async function startBroker(port = 0) {
  const aedes = await Aedes.createBroker();
  const published = [];
  aedes.on('publish', (p, c) => {
    if (c) published.push({ topic: p.topic, payload: Buffer.from(p.payload), clientId: c.id, qos: p.qos, retain: p.retain });
  });
  const server = net.createServer(aedes.handle);
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    aedes,
    port: server.address().port,
    published,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => aedes.close(() => r()));
      await new Promise((r) => server.close(() => r()));
    },
  };
}

/** A plain MQTT client acting as the remote side (consumer / device). */
async function remoteClient(port, id) {
  const c = mqtt.connect(`mqtt://127.0.0.1:${port}`, { clientId: id, reconnectPeriod: 100, connectTimeout: 2000 });
  await new Promise((resolve, reject) => {
    c.once('connect', resolve);
    c.once('error', reject);
  });
  const messages = [];
  c.on('message', (topic, payload) => {
    let json;
    try {
      json = JSON.parse(payload.toString());
    } catch {
      json = undefined;
    }
    messages.push({ topic, payload, json });
  });
  return { client: c, messages, close: () => new Promise((r) => c.end(true, {}, r)) };
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

/** POST JSON to the engine's localhost server. */
function post(port, p, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function profile(id, port) {
  return {
    id,
    name: id,
    provider: 'generic',
    protocolVersion: '3.1.1',
    transport: 'tcp',
    host: '127.0.0.1',
    port,
    clientId: `nf-${id}`,
    keepalive: 10,
    clean: true,
    reconnect: { initialDelayMs: 100, maxDelayMs: 400, jitter: 0 },
  };
}

/** Test protocol with every direction: edge export + edge inbound write, host ingest + host writes. */
const RW_PROTOCOL = {
  apiVersion: 'nf.mqtt/v1',
  kind: 'ProtocolDefinition',
  metadata: { id: 'e2e-rw', name: 'E2E read/write', version: '1.0.0', description: 'Engine-broker integration test protocol' },
  parameters: [{ name: 'prefix', type: 'string', default: 'e2e', required: true }],
  codecs: { j: { type: 'json', nan: 'drop' } },
  writePolicy: { allow: '{{ p.writable }}', priority: 12, context: 'device' },
  roles: {
    edge: {
      export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}', group: 'device' },
      outbound: [
        {
          name: 'values',
          trigger: ['cov'],
          topic: '{{ params.prefix }}/out/{{ group.device }}',
          codec: 'j',
          qos: 1,
          payload: { points: [{ $each: '{{ points }}', $as: 'p', name: '{{ p.externalName }}', value: '{{ p.value }}' }] },
        },
      ],
      inbound: [
        {
          name: 'set',
          topic: '{{ params.prefix }}/cmd/{device}/{point}',
          codec: 'j',
          kind: 'write',
          write: { target: '{{ t.point }}', device: '{{ t.device }}', value: '{{ msg.value }}' },
        },
      ],
    },
    host: {
      inbound: [
        {
          name: 'data',
          topic: '{{ params.prefix }}/in/{device}',
          codec: 'j',
          kind: 'data',
          foreach: { path: '{{ msg.points }}', as: 'pt' },
          point: {
            key: "{{ t.device & '/' & pt.name }}",
            name: "{{ t.device & '/' & pt.name }}",
            parent: '{{ t.device }}',
            writable: true,
            value: '{{ pt.value }}',
            timestamp: '{{ msg.ts }}',
          },
        },
      ],
      writes: {
        group: '{{ w.point.attrs.device }}',
        topic: '{{ params.prefix }}/set/{{ group.key }}',
        codec: 'j',
        qos: 1,
        payload: { writes: [{ $each: '{{ writes }}', $as: 'w', point: '{{ w.point.name }}', value: '{{ w.value }}' }] },
      },
    },
  },
  fixtures: [
    {
      name: 'edge-values',
      role: 'edge',
      route: 'values',
      context: { group: { device: 'D' }, points: [{ externalName: 'x', value: 1 }] },
      expect: { topic: 'e2e/out/D', payload: { points: [{ name: 'x', value: 1 }] } },
    },
    {
      name: 'edge-set',
      role: 'edge',
      route: 'set',
      inbound: { topic: 'e2e/cmd/D/x', payload: { value: 2 } },
      // fixtures cannot seed exported points, so the target does not resolve offline
      expect: { matched: ['set'], errors: ['unknown write target D/x'] },
    },
    {
      name: 'host-data',
      role: 'host',
      route: 'data',
      inbound: { topic: 'e2e/in/D', payload: { ts: 1728400000000, points: [{ name: 'x', value: 3 }] } },
      expect: { points: [{ key: 'D/x', value: 3 }] },
    },
  ],
};

/** Bundled/example protocols to run through the edge path when present and valid. */
const OPTIONAL_EDGE = ['generic-json', 'udmi', 'ms-sdlt'];

// ------------------------------------------------------------------ setup

let broker;
let root;
let nf;
let engine;
let registry;
let remote;
const optionalEdge = [];

const POINTS = [
  { uuid: '11111111-1111-4111-8111-000000000001', name: 'sat', value: 13.4, writable: false },
  { uuid: '11111111-1111-4111-8111-000000000002', name: 'sp', value: 20, writable: true },
  { uuid: '11111111-1111-4111-8111-000000000003', name: 'ro', value: 1, writable: false },
];

function seedPoints(fake) {
  for (const p of POINTS) {
    fake.addPoint({
      uuid: p.uuid,
      name: p.name,
      layer: 'hpl:bacnet:1',
      value: p.value,
      writable: p.writable,
      units: 'DEGREES_CELSIUS',
      attrs: { device_id: 'AHU-1', udmi_device_id: 'AHU-1', site: 'SITE1' },
      layers: { model: { equipRef: 'AHU-1', class: 'supplyAirTemp' } },
    });
  }
}

function makeRegistry() {
  return new ProtocolRegistry({
    dirs: [
      { dir: path.join(REPO, 'protocols'), source: 'bundled' },
      { dir: path.join(REPO, 'protocols', 'examples'), source: 'bundled' },
      { dir: path.join(root, 'local', 'protocols'), source: 'local' },
    ],
    behaviors,
  });
}

beforeAll(async () => {
  broker = await startBroker();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-engine-broker-'));
  fs.mkdirSync(path.join(root, 'local', 'protocols'), { recursive: true });
  fs.writeFileSync(path.join(root, 'local', 'protocols', 'e2e-rw-1.0.0.yaml'), YAML.stringify(RW_PROTOCOL));

  const conns = path.join(root, 'local', 'connections');
  const integs = path.join(root, 'local', 'integrations');
  for (const id of ['edge-min', 'edge-rw', 'host-rw']) writeJson(path.join(conns, `${id}.json`), profile(id, broker.port));

  writeJson(path.join(integs, 'edge-min.json'), {
    id: 'edge-min',
    name: 'Minimal export',
    enabled: true,
    protocol: { id: 'minimal', version: '^1' },
    role: 'edge',
    connection: 'edge-min',
    params: { prefix: 'min' },
    select: { query: { field: { property: 'device_id', exists: true } } },
    intervalMs: 300,
  });
  writeJson(path.join(integs, 'edge-rw.json'), {
    id: 'edge-rw',
    name: 'RW edge',
    enabled: true,
    protocol: { id: 'e2e-rw' },
    role: 'edge',
    connection: 'edge-rw',
    params: { prefix: 'e2e' },
    select: { query: { field: { property: 'device_id', exists: true } } },
  });
  writeJson(path.join(integs, 'host-rw.json'), {
    id: 'host-rw',
    name: 'RW host',
    enabled: true,
    protocol: { id: 'e2e-rw' },
    role: 'host',
    connection: 'host-rw',
    params: { prefix: 'e2e' },
  });

  // Optional protocols: only when the file exists, validates, and has an edge role.
  registry = makeRegistry();
  await registry.load();
  for (const id of OPTIONAL_EDGE) {
    const e = registry.find(id);
    if (!e || !e.valid || !e.compiled.roles.edge) continue;
    const fx = (e.compiled.fixtures || []).find((f) => (f.role || 'edge') === 'edge' && f.params) || {};
    const iid = `edge-opt-${id}`;
    writeJson(path.join(conns, `${iid}.json`), profile(iid, broker.port));
    writeJson(path.join(integs, `${iid}.json`), {
      id: iid,
      name: `optional ${id}`,
      enabled: true,
      protocol: { id },
      role: 'edge',
      connection: iid,
      params: fx.params || {},
      select: { query: { field: { property: 'device_id', exists: true } } },
      intervalMs: 300,
    });
    optionalEdge.push({ id, integration: iid, clientId: `nf-${iid}` });
  }

  nf = nfFake.create();
  seedPoints(nf);
  remote = await remoteClient(broker.port, 'remote-side');
  await new Promise((r) => remote.client.subscribe('#', { qos: 1 }, r));

  engine = new Engine({ nf, log: quietLog, root, port: 0, registry });
  await engine.start();
  await waitFor(() => {
    const st = engine.status();
    return st.connections.length > 0 && st.connections.every((c) => c.state === 'connected');
  }, { timeout: 10000, what: 'all engine connections connected' });
}, 30000);

afterAll(async () => {
  if (engine) await engine.stop().catch(() => {});
  if (remote) await remote.close().catch(() => {});
  if (broker) await broker.close().catch(() => {});
});

// ------------------------------------------------------------------ tests

describe('engine + broker: startup', () => {
  it('the test protocol passes its own fixtures', async () => {
    const { runFixtures } = require('../../lib/engine');
    const r = registry.check(RW_PROTOCOL);
    expect(r.errors).toEqual([]);
    const results = await runFixtures(r.compiled, { behaviors });
    expect(results.filter((x) => !x.ok)).toEqual([]);
  });

  it('starts every configured integration without errors', () => {
    const st = engine.status();
    const failed = st.integrations.filter((i) => i.state === 'error');
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(st.integrations.map((i) => i.id).sort()).toEqual(['edge-min', 'edge-rw', 'host-rw', ...optionalEdge.map((o) => o.integration)].sort());
    expect(st.configErrors).toEqual([]);
    // every optional protocol that exists and validates is exercised
    for (const id of OPTIONAL_EDGE) {
      const e = registry.find(id);
      if (e && e.valid && e.compiled.roles.edge) expect(optionalEdge.map((o) => o.id)).toContain(id);
    }
  });
});

describe('edge: NF points → MQTT', () => {
  it('minimal.yaml publishes the selected points on the interval and on change', async () => {
    const msg = await waitFor(() => remote.messages.find((m) => m.topic === 'min/AHU-1/values'), { timeout: 5000, what: 'min/AHU-1/values' });
    expect(msg.json.points).toEqual(expect.arrayContaining([{ name: 'sat', value: 13.4 }, { name: 'sp', value: 20 }]));
    expect(typeof msg.json.ts).toBe('number');

    // A value change (COV) is published with the new value.
    nf.emitUpdate(POINTS[0].uuid, 14.25);
    await waitFor(() => remote.messages.some((m) => m.topic === 'min/AHU-1/values' && m.json.points.some((p) => p.name === 'sat' && p.value === 14.25)), { what: 'COV publish of sat=14.25' });
  });

  it('the e2e-rw edge publishes on COV with the external names', async () => {
    nf.emitUpdate(POINTS[2].uuid, 2);
    const msg = await waitFor(() => remote.messages.find((m) => m.topic === 'e2e/out/AHU-1' && m.json.points.some((p) => p.name === 'ro' && p.value === 2)), { what: 'e2e/out/AHU-1' });
    expect(msg.json.points.length).toBeGreaterThanOrEqual(1);
  });

  it('optional bundled/example protocols publish something for the seeded device', async (ctx) => {
    if (!optionalEdge.length) ctx.skip();
    for (const o of optionalEdge) {
      nf.emitUpdate(POINTS[0].uuid, 15 + Math.random());
      const st = engine.status().integrations.find((i) => i.id === o.integration);
      expect(st && st.state, `${o.id}: ${st && st.error}`).not.toBe('error');
      const m = await waitFor(() => broker.published.find((x) => x.clientId === o.clientId && x.payload.length > 0), { timeout: 8000, what: `a publish from the ${o.id} integration` });
      // JSON protocols must produce parseable payloads mentioning the seeded device or site
      const text = m.payload.toString('utf8');
      expect(() => JSON.parse(text), `${o.id} payload on ${m.topic}`).not.toThrow();
      expect(`${m.topic} ${text}`).toMatch(/AHU-1|SITE1|sat|sp/);
    }
  });
});

describe('host: MQTT → NF points', () => {
  it('telemetry becomes point upserts on the app layer and data', async () => {
    await new Promise((r) => remote.client.publish('e2e/in/AHU-9', JSON.stringify({ ts: 1728400000000, points: [{ name: 'sp', value: 18.5 }, { name: 'zat', value: 21 }] }), { qos: 1 }, r));
    const up = await waitFor(() => (nf.calls.upsert || []).flat().find((p) => p.name === 'AHU-9/sp'), { what: 'upsert of AHU-9/sp' });
    expect(up.layer).toBe('mqtt');
    expect(up.hplDriver).toBe('mqtt');
    expect(up.attrs).toMatchObject({ integration: 'host-rw', device: 'AHU-9', point: 'AHU-9/sp' });
    expect(up.writable).toBe(true);
    await waitFor(() => nf.history(up.uuid).some((h) => h.value === 18.5 && h.ts === 1728400000000), { what: 'data for AHU-9/sp' });
    const zat = (nf.calls.upsert || []).flat().find((p) => p.name === 'AHU-9/zat');
    expect(zat).toBeTruthy();
  });
});

describe('writes', () => {
  it('an inbound MQTT command becomes a command-service write at the policy priority', async () => {
    const before = (nf.calls.write || []).length;
    await new Promise((r) => remote.client.publish('e2e/cmd/AHU-1/sp', JSON.stringify({ value: 21.5 }), { qos: 1 }, r));
    const call = await waitFor(() => (nf.calls.write || []).slice(before).find((c) => c.writes.some((w) => w.uuid === POINTS[1].uuid)), { what: 'commands.write for sp' });
    const w = call.writes.find((x) => x.uuid === POINTS[1].uuid);
    expect(w).toMatchObject({ value: 21.5, priority: 12 });
    const started = (nf.calls.start || []).map((s) => s.name);
    expect(started).toContain('mqtt:edge-rw:AHU-1');
    expect(nf.priorityArray(POINTS[1].uuid)).toMatchObject({ 12: expect.objectContaining({ value: 21.5 }) });
  });

  it('the write policy refuses non-writable points', async () => {
    const before = (nf.calls.write || []).length;
    await new Promise((r) => remote.client.publish('e2e/cmd/AHU-1/ro', JSON.stringify({ value: 5 }), { qos: 1 }, r));
    await new Promise((r) => setTimeout(r, 300));
    expect((nf.calls.write || []).slice(before).some((c) => c.writes.some((w) => w.uuid === POINTS[2].uuid))).toBe(false);
  });

  it('an NF driver write to an ingested point is published to MQTT', async () => {
    const up = (nf.calls.upsert || []).flat().find((p) => p.name === 'AHU-9/sp');
    expect(up, 'host test ran first').toBeTruthy();
    const n0 = remote.messages.length;
    const res = await post(engine.port, '/driver/write', {
      writes: [{
        point: { uuid: up.uuid, layer: 'default', hplDriver: 'mqtt', splitAttrs: [{ layer: 'mqtt', attrs: { integration: 'host-rw', device: 'AHU-9' } }] },
        value: { normalized: { real: 42 } },
        options: {},
      }],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    const msg = await waitFor(() => remote.messages.slice(n0).find((m) => m.topic === 'e2e/set/AHU-9'), { what: 'e2e/set/AHU-9' });
    expect(msg.json).toEqual({ writes: [{ point: 'AHU-9/sp', value: 42 }] });
    // the app records the written value itself (a driver write does not update NF's value)
    await waitFor(() => nf.history(up.uuid).some((h) => h.value === 42), { what: 'written value recorded' });
    // /driver/read now reports it
    const rd = await post(engine.port, '/driver/read', { reads: [{ point: { uuid: up.uuid, splitAttrs: [{ layer: 'mqtt', attrs: { integration: 'host-rw' } }] } }] });
    expect(rd.body.results[0]).toMatchObject({ uuid: up.uuid, hplValue: { real: 42 } });
  });

  it('a driver write for a point no integration owns is answered with an error, not an HTTP failure', async () => {
    const res = await post(engine.port, '/driver/write', { writes: [{ point: { uuid: '99999999-9999-4999-8999-999999999999' }, value: { normalized: { real: 1 } } }] });
    expect(res.status).toBe(200);
    expect(res.body.errors[0].error.message).toMatch(/no running MQTT integration/);
  });
});

describe('reconnect', () => {
  it('resumes ingest and export after the broker restarts on the same port', async () => {
    const port = broker.port;
    await remote.close();
    await broker.close();
    await waitFor(() => engine.status().connections.every((c) => c.state !== 'connected'), { timeout: 5000, what: 'engine sees the broker go away' });

    broker = await startBroker(port);
    remote = await remoteClient(port, 'remote-side-2');
    await new Promise((r) => remote.client.subscribe('#', { qos: 1 }, r));
    await waitFor(() => engine.status().connections.every((c) => c.state === 'connected'), { timeout: 10000, what: 'engine reconnected' });

    // export resumes (subscriptions are restored by the engine on a clean session)
    nf.emitUpdate(POINTS[0].uuid, 16.5);
    await waitFor(() => remote.messages.some((m) => m.topic === 'min/AHU-1/values' && m.json.points.some((p) => p.name === 'sat' && p.value === 16.5)), { timeout: 5000, what: 'export after reconnect' });

    // ingest resumes
    await new Promise((r) => remote.client.publish('e2e/in/AHU-9', JSON.stringify({ ts: 1728400060000, points: [{ name: 'sp', value: 19.25 }] }), { qos: 1 }, r));
    const up = (nf.calls.upsert || []).flat().find((p) => p.name === 'AHU-9/sp');
    await waitFor(() => nf.history(up.uuid).some((h) => h.value === 19.25), { timeout: 5000, what: 'ingest after reconnect' });

    // inbound commands resume
    await new Promise((r) => remote.client.publish('e2e/cmd/AHU-1/sp', JSON.stringify({ value: 22 }), { qos: 1 }, r));
    await waitFor(() => (nf.calls.write || []).some((c) => c.writes.some((w) => w.uuid === POINTS[1].uuid && w.value === 22)), { timeout: 5000, what: 'command after reconnect' });
  }, 30000);
});
