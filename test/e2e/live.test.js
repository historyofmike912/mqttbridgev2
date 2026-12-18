/**
 * Live end-to-end test against a real NF (local docker compose or a site such as Meridian).
 * Skipped unless NF_URL is set. See test/e2e/README.md.
 *
 * Flow (everything an agent or the UI does, through the NF REST API):
 *   1. install or update the app (git URL, or by writing the repo's files), wait for its hooks;
 *   2. import a test protocol with admin import-protocol, write a connection profile and two
 *      integrations through the files API, admin reload;
 *   3. host ingest: publish telemetry → the points appear on the "mqtt" layer with values;
 *   4. edge export: the ingested points are exported → publishes arrive at the broker;
 *   5. writes: an MQTT command → NF command service → the app's layer driver → MQTT publish,
 *      and a direct NF command write → MQTT publish;
 *   6. clean up the test's config files (points stay; see README).
 *
 * Environment:
 *   NF_URL            NF base URL, e.g. http://localhost:8080 or https://<site>/http-8080/localhost   (required)
 *   NF_TOKEN          Bearer token (optional; needed on sites with auth)
 *   NF_APP_ID         app id (default nf-mqtt-bridge-e2e)
 *   NF_APP_GIT_URL    create/upgrade the app from this git URL (default: use the existing app, else write files)
 *   NF_GIT_TOKEN      git token for a private repo
 *   NF_APP_INSTALL    "git" | "files" | "existing" (default: git if NF_APP_GIT_URL, else existing-or-files)
 *   MQTT_URL          broker as seen from this machine (default mqtt://127.0.0.1:1883)
 *   NF_MQTT_HOST/PORT broker as seen from NF (default: MQTT_URL's host/port)
 *   NF_MQTT_TRANSPORT tcp | tls (default tcp)
 *   NF_E2E_KEEP=1     keep the test's integration/connection files afterwards
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNfClient } from './nf-client.js';

const require = createRequire(import.meta.url);
const REPO = path.resolve(__dirname, '../..');

const NF_URL = process.env.NF_URL;
const APP = process.env.NF_APP_ID || 'nf-mqtt-bridge-e2e';
const GIT_URL = process.env.NF_APP_GIT_URL || '';
const MODE = process.env.NF_APP_INSTALL || (GIT_URL ? 'git' : 'auto');
const MQTT_URL = process.env.MQTT_URL || 'mqtt://127.0.0.1:1883';
const mq = new URL(MQTT_URL.replace(/^mqtts?:/, 'http:'));
const NF_MQTT_HOST = process.env.NF_MQTT_HOST || mq.hostname;
const NF_MQTT_PORT = Number(process.env.NF_MQTT_PORT || mq.port || 1883);
const RUN = `e2e${crypto.randomBytes(3).toString('hex')}`;
const CONN_ID = `${RUN}-broker`;
const HOST_ID = `${RUN}-host`;
const EDGE_ID = `${RUN}-edge`;

/** Live test protocol: host ingest + host writes; edge export of those points + edge commands. */
function liveProtocol() {
  return {
    apiVersion: 'nf.mqtt/v1',
    kind: 'ProtocolDefinition',
    metadata: { id: 'e2e-live', name: 'E2E live', version: '1.0.0', description: 'nf-mqtt-bridge live end-to-end test protocol' },
    parameters: [{ name: 'prefix', type: 'string', required: true, default: 'e2e' }],
    codecs: { j: { type: 'json', nan: 'drop' } },
    writePolicy: { allow: '{{ p.writable }}', priority: 13, context: 'device', lifetime: '2m' },
    roles: {
      host: {
        inbound: [{
          name: 'data',
          topic: '{{ params.prefix }}/in/{device}',
          codec: 'j',
          kind: 'data',
          foreach: { path: '{{ msg.points }}', as: 'pt' },
          point: {
            key: "{{ t.device & '/' & pt.name }}",
            name: "{{ t.device & '/' & pt.name }}",
            parent: '{{ t.device }}',
            attrs: { pname: '{{ pt.name }}' },
            writable: true,
            value: '{{ pt.value }}',
          },
        }],
        writes: {
          group: '{{ w.point.attrs.device }}',
          topic: '{{ params.prefix }}/set/{{ group.key }}',
          codec: 'j',
          qos: 1,
          payload: { writes: [{ $each: '{{ writes }}', $as: 'w', point: '{{ w.point.attrs.pname }}', value: '{{ w.value }}' }] },
        },
      },
      edge: {
        export: { device: '{{ p.attrs.device }}', name: '{{ p.attrs.pname }}', group: 'device' },
        outbound: [{
          name: 'values',
          trigger: ['cov', 'interval'],
          topic: '{{ params.prefix }}/out/{{ group.device }}',
          codec: 'j',
          qos: 1,
          payload: { points: { $eachMap: '{{ points }}', $as: 'p', $key: '{{ p.externalName }}', $value: '{{ p.value }}' } },
        }],
        inbound: [{
          name: 'cmd',
          topic: '{{ params.prefix }}/cmd/{device}/{point}',
          codec: 'j',
          kind: 'write',
          write: { target: '{{ t.point }}', device: '{{ t.device }}', value: '{{ msg.value }}' },
        }],
      },
    },
    fixtures: [
      { name: 'host', role: 'host', route: 'data', inbound: { topic: 'e2e/in/D', payload: { points: [{ name: 'x', value: 1 }] } }, expect: { points: [{ key: 'D/x', value: 1 }] } },
      { name: 'edge', role: 'edge', route: 'values', context: { group: { device: 'D' }, points: [{ externalName: 'x', value: 1 }] }, expect: { topic: 'e2e/out/D', payload: { points: { x: 1 } } } },
      { name: 'cmd', role: 'edge', route: 'cmd', inbound: { topic: 'e2e/cmd/D/x', payload: { value: 2 } }, expect: { matched: ['cmd'], errors: ['unknown write target D/x'] } }, // fixtures cannot seed exported points
      { name: 'set', role: 'host', route: 'writes', driverWrites: [{ point: { uuid: '00000000-0000-4000-8000-000000000001', splitAttrs: [{ layer: 'mqtt', attrs: { device: 'D', pname: 'x' } }] }, value: 5 }], expect: { publishes: [{ topic: 'e2e/set/D', payload: { writes: [{ point: 'x', value: 5 }] } }] } },
    ],
  };
}

async function waitFor(fn, { timeout = 60000, interval = 1000, what = 'condition' } = {}) {
  const t0 = Date.now();
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() - t0 > timeout) throw new Error(`timed out after ${timeout} ms waiting for ${what}${last ? ` (last error: ${last.message})` : ''}`);
    await sleep(interval);
  }
}

describe.skipIf(!NF_URL)('live NF end-to-end', () => {
  const nfc = NF_URL ? createNfClient({ url: NF_URL, token: process.env.NF_TOKEN }) : null;
  const nf = NF_URL ? require('../../lib/nf').create({ http: nfc.http }) : null;
  const YAML = require('yaml');
  const mqtt = require('mqtt');
  let broker;
  const received = [];
  const prefix = RUN;
  const admin = (action, args, opts) => nfc.hooks.run(APP, 'admin', action, args, opts);

  beforeAll(async () => {
    broker = mqtt.connect(MQTT_URL, { clientId: `${RUN}-tester`, reconnectPeriod: 1000 });
    await new Promise((resolve, reject) => {
      broker.once('connect', resolve);
      broker.once('error', reject);
    });
    broker.on('message', (topic, payload) => {
      let json;
      try {
        json = JSON.parse(payload.toString());
      } catch {
        json = undefined;
      }
      received.push({ topic, json, at: Date.now() });
    });
    await new Promise((r) => broker.subscribe(`${prefix}/#`, { qos: 1 }, r));
  }, 30000);

  afterAll(async () => {
    if (nfc && !process.env.NF_E2E_KEEP) {
      for (const p of [`local/integrations/${HOST_ID}.json`, `local/integrations/${EDGE_ID}.json`, `local/connections/${CONN_ID}.json`]) await nfc.files.remove(APP, p).catch(() => {});
      await admin('reload', {}).catch(() => {});
    }
    if (broker) await new Promise((r) => broker.end(true, {}, r));
  }, 120000);

  it('installs or updates the app and its hooks come up', async () => {
    let app = await nfc.apps.get(APP);
    if (MODE === 'git') {
      if (!app) await nfc.apps.create({ id: APP, name: 'MQTT Bridge (e2e)', gitUrl: GIT_URL, gitAuthToken: process.env.NF_GIT_TOKEN });
      else await nfc.apps.upgrade(APP, process.env.NF_GIT_TOKEN);
    } else if (MODE === 'files' || (MODE === 'auto' && !app)) {
      // Not live-verified: create an empty app, write the tracked files, install deps, restart.
      if (!app) await nfc.apps.create({ id: APP, name: 'MQTT Bridge (e2e)' });
      const tracked = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' }).split('\n').filter((f) => f && !f.startsWith('test/') && !f.startsWith('.github/') && !f.startsWith('docs/'));
      for (const f of tracked) await nfc.files.write(APP, f, fs.readFileSync(path.join(REPO, f)));
      await nfc.apps.installDependencies(APP);
      await nfc.apps.restart(APP);
    } else if (!app) {
      throw new Error(`app ${APP} is not installed; set NF_APP_GIT_URL or NF_APP_INSTALL=files`);
    }
    app = await waitFor(async () => {
      const a = await nfc.apps.get(APP);
      const names = ((a && a.hooks) || []).map((h) => h.name);
      return names.includes('admin') && names.includes('engine') ? a : null;
    }, { timeout: 300000, interval: 3000, what: 'the admin and engine hooks' });
    expect(app.layer && app.layer.name).toBe('mqtt');
    // The engine starts within a minute (scheduled hook).
    const st = await waitFor(() => admin('status', {}).then((s) => (s && s.engine && s.engine.ok ? s : null)), { timeout: 150000, interval: 5000, what: 'the engine to answer status' });
    expect(st.engine.port).toBeTruthy();
  }, 600000);

  it('validates and imports the test protocol', async () => {
    const yaml = YAML.stringify(liveProtocol());
    const v = await admin('validate', { content: yaml, filename: 'e2e-live.yaml' });
    expect(v.errors).toEqual([]);
    expect(v.valid).toBe(true);
    const imp = await admin('import-protocol', { content: yaml, filename: 'e2e-live.yaml', force: false });
    expect(imp).toMatchObject({ ok: true, id: 'e2e-live', version: '1.0.0' });
    const fx = await admin('fixtures', { id: 'e2e-live' });
    expect(fx.results.filter((r) => !r.ok)).toEqual([]);
    const list = await admin('list-protocols', {});
    expect(list.map((p) => p.id)).toContain('e2e-live');
  }, 180000);

  it('writes the connection and integrations, tests the connection and reloads', async () => {
    await nfc.files.write(APP, `local/connections/${CONN_ID}.json`, {
      id: CONN_ID,
      name: 'e2e broker',
      provider: 'generic',
      protocolVersion: '3.1.1',
      transport: process.env.NF_MQTT_TRANSPORT || 'tcp',
      host: NF_MQTT_HOST,
      port: NF_MQTT_PORT,
      clientId: `nf-${RUN}`,
      keepalive: 30,
      clean: true,
    });
    await nfc.files.write(APP, `local/integrations/${HOST_ID}.json`, {
      id: HOST_ID, name: 'e2e host', enabled: true, protocol: { id: 'e2e-live', version: '1.0.0' }, role: 'host', connection: CONN_ID, params: { prefix },
    });
    const tc = await admin('test-connection', { connection: CONN_ID });
    expect(tc.stages.filter((s) => !s.ok), JSON.stringify(tc.stages)).toEqual([]);
    const vi = await admin('validate', { integration: HOST_ID });
    expect(vi.errors).toEqual([]);
    const rl = await admin('reload', {});
    expect(rl.failed).toEqual([]);
    expect([...rl.started, ...rl.restarted, ...rl.unchanged]).toContain(HOST_ID);
    await waitFor(async () => {
      const s = await admin('status', {});
      const c = s.connections.find((x) => x.id === CONN_ID);
      return c && c.state === 'connected';
    }, { timeout: 60000, what: 'the engine connection' });
  }, 240000);

  let spUuid;
  it('host: telemetry published to the broker becomes NF points with values', async () => {
    const payload = JSON.stringify({ points: [{ name: 'sp', value: 21.5 }, { name: 'zat', value: 22.25 }] });
    const found = await waitFor(async () => {
      await new Promise((r) => broker.publish(`${prefix}/in/DEV1`, payload, { qos: 1 }, r));
      await sleep(1500);
      const pts = await nf.points.query({ field: { property: 'integration', text: HOST_ID } }, { layer: 'mqtt' });
      return pts.find((p) => p.name === 'DEV1/sp') ? pts : null;
    }, { timeout: 60000, interval: 2000, what: 'ingested points' });
    const sp = found.find((p) => p.name === 'DEV1/sp');
    spUuid = sp.uuid;
    const latest = await waitFor(async () => {
      const l = await nf.points.latest([spUuid]);
      return l[spUuid] && l[spUuid].value === 21.5 ? l[spUuid] : null;
    }, { timeout: 30000, what: 'the ingested value' });
    expect(latest.value).toBe(21.5);
    expect(found.map((p) => p.name)).toEqual(expect.arrayContaining(['DEV1/sp', 'DEV1/zat']));
  }, 120000);

  it('edge: the ingested points are exported back to the broker', async () => {
    // The exporter snapshots its selection at start, so the edge starts after the points exist.
    await nfc.files.write(APP, `local/integrations/${EDGE_ID}.json`, {
      id: EDGE_ID,
      name: 'e2e edge',
      enabled: true,
      protocol: { id: 'e2e-live', version: '1.0.0' },
      role: 'edge',
      connection: CONN_ID,
      params: { prefix },
      select: { layer: 'mqtt', query: { field: { property: 'integration', text: HOST_ID } } },
      intervalMs: 5000,
    });
    const rl = await admin('reload', {});
    expect(rl.failed).toEqual([]);
    const msg = await waitFor(() => received.find((m) => m.topic === `${prefix}/out/DEV1` && m.json && m.json.points && m.json.points.sp === 21.5), { timeout: 60000, what: `${prefix}/out/DEV1` });
    expect(msg.json.points.zat).toBe(22.25);
    const pv = await admin('preview', { integration: EDGE_ID, device: 'DEV1' });
    expect(pv.publishes.some((p) => p.topic === `${prefix}/out/DEV1`)).toBe(true);
  }, 180000);

  it('writes: an MQTT command reaches the ingested point through the command service and the layer driver', async () => {
    const n0 = received.length;
    await new Promise((r) => broker.publish(`${prefix}/cmd/DEV1/sp`, JSON.stringify({ value: 19 }), { qos: 1 }, r));
    const set = await waitFor(() => received.slice(n0).find((m) => m.topic === `${prefix}/set/DEV1`), { timeout: 60000, what: `${prefix}/set/DEV1` });
    expect(set.json.writes).toEqual([{ point: 'sp', value: 19 }]);
    const st = await admin('status', { audit: 20 });
    expect(st.integrations.find((i) => i.id === EDGE_ID).state).not.toBe('error');
  }, 120000);

  it('writes: a direct NF command write is published by the host integration', async () => {
    const n0 = received.length;
    const cmd = await nf.commands.start({ name: `${RUN}-direct`, durationMs: 60000 });
    const r = await nf.commands.write({ commandId: cmd.id, writes: [{ uuid: spUuid, layer: 'mqtt', value: 17.5, priority: 12 }] });
    expect(r.errors || []).toEqual([]);
    const set = await waitFor(() => received.slice(n0).find((m) => m.topic === `${prefix}/set/DEV1` && m.json.writes.some((w) => w.value === 17.5)), { timeout: 60000, what: 'the direct write' });
    expect(set.json.writes[0].point).toBe('sp');
    await nf.commands.cancel(cmd.id);
  }, 120000);
});

// Always runs (no NF needed): keeps the live test's protocol honest, so a live run never fails on
// a protocol mistake.
describe('live test protocol (offline)', () => {
  it('validates and passes its fixtures', async () => {
    const { ProtocolRegistry } = require('../../lib/protocol');
    const { runFixtures } = require('../../lib/engine');
    const behaviors = require('../../lib/behaviors');
    const reg = new ProtocolRegistry({ behaviors, dirs: [] });
    const r = reg.check(liveProtocol());
    expect(r.errors).toEqual([]);
    const results = await runFixtures(r.compiled, { behaviors });
    expect(results.filter((x) => !x.ok)).toEqual([]);
    expect(results).toHaveLength(4);
  });
});
