import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const { def, flush, NS, NOW, RecordingConnection, nfFake, behaviorRegistry, behavior } = require('./engine-helpers');
const { Engine } = require('../../lib/engine');
const { nameUuid } = require('../../lib/engine/uuid');

const hostDef = () => def({
  host: {
    identity: { layer: 'hpl:t:{{ integration.id }}', uuid: { namespace: NS, algorithm: 'md5' } },
    inbound: [{
      name: 'data', topic: 'dev/{device}/data', kind: 'data',
      foreach: { path: '{{ msg.points }}', as: 'pt' },
      point: { key: "{{ t.device & '/' & pt.name }}", name: '{{ pt.name }}', parent: '{{ t.device }}', attrs: { metric: '{{ pt.name }}' }, value: '{{ pt.v }}' },
    }],
    writes: {
      group: '{{ w.point.attrs.device }}',
      topic: 'dev/{{ group.key }}/cmd',
      payload: { set: [{ $each: '{{ writes }}', $as: 'w', name: '{{ w.point.attrs.metric }}', value: '{{ w.value }}' }] },
    },
  },
}, { metadata: { id: 'hosttest', name: 'Host test', version: '1.0.0' } });

const edgeDef = () => def({
  edge: {
    export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' },
    outbound: [{ name: 'values', trigger: ['interval'], topic: 'out/{{ group.device }}', payload: { n: '{{ $count(points) }}', v: '{{ points[0].value }}' } }],
    inbound: [{ name: 'w', topic: 'in/{device}/{name}', kind: 'write', write: { target: '{{ t.name }}', device: '{{ t.device }}', value: '{{ msg }}' } }],
  },
}, { metadata: { id: 'edgetest', name: 'Edge test', version: '1.0.0' } });

/** @type {Engine[]} */
const engines = [];
afterEach(async () => {
  while (engines.length) await engines.pop().stop();
});

function tmpRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-engine-'));
  for (const [rel, obj] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj));
  }
  return root;
}

function registryOf(defs) {
  return { load: async () => {}, get: (id) => { const d = defs[id]; if (!d) throw new Error(`protocol ${id} not found`); return { definition: d }; } };
}

async function startEngine(files, o = {}) {
  const root = tmpRoot(files);
  const conns = [];
  const nf = o.nf || nfFake.create();
  const engine = new Engine({
    nf,
    root,
    port: 0,
    registry: registryOf(o.defs || { hosttest: hostDef(), edgetest: edgeDef() }),
    deps: { behaviors: behaviorRegistry(o.behaviors || {}) },
    createConnection: async (profile) => {
      const conn = new RecordingConnection({ connected: false });
      conns.push({ profile, conn });
      return { conn, resolved: { mqttOptions: { clientId: `cid-${profile.id}` } } };
    },
  });
  engines.push(engine);
  await engine.start();
  await flush();
  return { engine, root, conns, nf };
}

async function post(port, p, body, raw) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw !== undefined ? raw : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

const conn1 = { id: 'c1', provider: 'generic', host: 'localhost', protocolVersion: '5' };
const hostInteg = { id: 'h1', name: 'Host 1', role: 'host', protocol: { id: 'hosttest' }, connection: 'c1' };
const edgeInteg = { id: 'e1', name: 'Edge 1', role: 'edge', protocol: 'edgetest', connection: 'c1', select: { layer: 'model', query: {} } };

describe('engine + driver server', () => {
  it('starts integrations sharing one connection and reports status', async () => {
    const { engine, conns } = await startEngine({ 'local/connections/c1.json': conn1, 'local/integrations/h1.json': hostInteg, 'local/integrations/e1.json': edgeInteg });
    expect(conns).toHaveLength(1);
    const st = engine.status();
    expect(st.integrations.map((i) => [i.id, i.state]).sort()).toEqual([['e1', 'running'], ['h1', 'running']]);
    expect(st.connections[0]).toMatchObject({ id: 'c1', integrations: expect.arrayContaining(['h1', 'e1']) });
    conns[0].conn.setState('connected');
    await flush();
    expect(conns[0].conn.subscribed.map((s) => s.filter).sort()).toEqual(['dev/+/data', 'in/+/+']);
  });

  it('routes driver writes to the owning host integration, publishes, records the value and serves reads', async () => {
    const { engine, conns, nf } = await startEngine({ 'local/connections/c1.json': conn1, 'local/integrations/h1.json': hostInteg });
    const conn = conns[0].conn;
    conn.setState('connected');
    conn.deliver('dev/D1/data', { points: [{ name: 'sp', v: 20 }] });
    await flush();
    const uuid = nameUuid(NS, 'D1/sp', 'md5');
    const point = { uuid, name: 'sp', layer: 'default', hplDriver: 'mqtt', splitAttrs: [{ layer: 'mqtt', attrs: { integration: 'h1', device: 'D1', metric: 'sp' } }] };

    let r = await post(engine.port, '/driver/read', { reads: [{ point, options: {} }] });
    expect(r.body).toEqual({ results: [{ uuid, hplValue: expect.objectContaining({ real: 20 }) }] });

    r = await post(engine.port, '/driver/write', { writes: [{ point, value: { normalized: { real: 21.5 } }, options: {} }] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({});
    expect(conn.published.map((p) => [p.topic, JSON.parse(p.payload.toString())])).toEqual([['dev/D1/cmd', { set: [{ name: 'sp', value: 21.5 }] }]]);
    expect(nf.history(uuid).map((h) => h.value)).toEqual([20, 21.5]);

    r = await post(engine.port, '/driver/read', { reads: [{ point, options: {} }] });
    expect(r.body.results[0].hplValue.real).toBe(21.5);

    // unknown point → per-point error, still 200
    r = await post(engine.port, '/driver/write', { writes: [{ point: { uuid: 'nope', layer: 'default', hplDriver: 'mqtt' }, value: { normalized: { real: 1 } } }] });
    expect(r.status).toBe(200);
    expect(r.body.errors[0]).toMatchObject({ uuid: 'nope', error: { message: expect.stringMatching(/no running MQTT integration/) } });

    // publish failure → error reply
    conn.failPublish = new Error('broker down');
    r = await post(engine.port, '/driver/write', { writes: [{ point, value: { normalized: { real: 22 } } }] });
    expect(r.body.errors).toEqual([{ uuid, error: { message: 'broker down' } }]);

    r = await post(engine.port, '/driver/status', {});
    expect(r.body).toEqual({ devices: [{ name: 'h1', status: 'STATUS_CONNECTED' }] });
  });

  it('answers 200 with a valid reply to malformed driver requests', async () => {
    const { engine } = await startEngine({ 'local/connections/c1.json': conn1, 'local/integrations/h1.json': hostInteg });
    const r = await post(engine.port, '/driver/write', null, '{bad');
    expect(r.status).toBe(400);
    const r2 = await post(engine.port, '/driver/write', {});
    expect(r2).toEqual({ status: 200, body: {} });
  });

  it('host writes go through behaviors (outbound_writes) when one handles them', async () => {
    const seen = [];
    const ow = behavior(() => ({ onWrites: (ws) => { seen.push(...ws); return { handled: true, errors: [{ uuid: ws[0].uuid, message: 'not confirmed' }] }; } }));
    const d = hostDef();
    d.roles.host.behaviors = { outbound_writes: {} };
    const { engine, conns } = await startEngine({ 'local/connections/c1.json': conn1, 'local/integrations/h1.json': hostInteg }, { defs: { hosttest: d }, behaviors: { outbound_writes: ow } });
    conns[0].conn.setState('connected');
    const point = { uuid: 'u1', layer: 'default', hplDriver: 'mqtt', splitAttrs: [{ layer: 'mqtt', attrs: { integration: 'h1' } }] };
    const r = await post(engine.port, '/driver/write', { writes: [{ point, value: { normalized: { boolean: true } }, options: { driverOptions: { operationPriority: 8 } } }] });
    expect(seen.map((w) => [w.uuid, w.value, w.priority])).toEqual([['u1', true, 8]]);
    expect(r.body).toEqual({ errors: [{ uuid: 'u1', error: { message: 'not confirmed' } }] });
  });

  it('admin API: status, messages, preview (outbound + inbound dry-run) and reload', async () => {
    const nf = nfFake.create();
    nf.addPoint({ uuid: '33333333-3333-4333-8333-333333333333', name: 'sat', layer: 'model', attrs: { device_id: 'AHU-9' }, value: 12 });
    const { engine, root, conns } = await startEngine({ 'local/connections/c1.json': conn1, 'local/integrations/e1.json': edgeInteg, 'local/integrations/h1.json': hostInteg }, { nf });
    let r = await post(engine.port, '/admin/status', {});
    expect(r.body.integrations).toHaveLength(2);

    const before = conns[0].conn.published.length;
    r = await post(engine.port, '/admin/preview', { integration: 'e1', device: 'AHU-9' });
    expect(r.body.publishes).toEqual([expect.objectContaining({ route: 'values', topic: 'out/AHU-9', payload: { n: 1, v: 12 }, valid: true })]);
    expect(conns[0].conn.published).toHaveLength(before);

    r = await post(engine.port, '/admin/preview', { integration: 'h1', inbound: { topic: 'dev/X/data', payload: { points: [{ name: 'a', v: 3 }] } } });
    expect(r.body.points).toEqual([expect.objectContaining({ key: 'X/a', value: 3, uuid: nameUuid(NS, 'X/a', 'md5') })]);
    expect(nf.calls.upsert || []).toHaveLength(0);

    r = await post(engine.port, '/admin/preview', { integration: 'e1', inbound: { topic: 'in/AHU-9/sat', payload: '15' } });
    expect(r.body.writes).toEqual([expect.objectContaining({ uuid: '33333333-3333-4333-8333-333333333333', value: 15, device: 'AHU-9' })]);
    expect(nf.calls.write || []).toHaveLength(0);

    // reload: change e1 only
    fs.writeFileSync(path.join(root, 'local/integrations/e1.json'), JSON.stringify(Object.assign({}, edgeInteg, { name: 'renamed' })));
    r = await post(engine.port, '/admin/reload', {});
    expect(r.body).toMatchObject({ restarted: ['e1'], unchanged: ['h1'], started: [], stopped: [] });
    fs.unlinkSync(path.join(root, 'local/integrations/h1.json'));
    r = await post(engine.port, '/admin/reload', {});
    expect(r.body).toMatchObject({ stopped: ['h1'], unchanged: ['e1'] });

    r = await post(engine.port, '/admin/messages', { integration: 'e1' });
    expect(Array.isArray(r.body.messages)).toBe(true);
    r = await post(engine.port, '/admin/nope', {});
    expect(r.status).toBe(404);
  });

  it('reports failed integrations without stopping the others; preview works for disabled ones', async () => {
    const nf = nfFake.create();
    nf.addPoint({ uuid: '44444444-4444-4444-8444-444444444444', name: 'p', layer: 'model', attrs: { device_id: 'D' }, value: 1 });
    const { engine } = await startEngine({
      'local/connections/c1.json': conn1,
      'local/integrations/e1.json': edgeInteg,
      'local/integrations/bad.json': { id: 'bad', role: 'edge', protocol: 'missing', connection: 'c1' },
      'local/integrations/off.json': Object.assign({}, edgeInteg, { id: 'off', enabled: false }),
      'local/integrations/broken.json': '{not json',
    }, { nf });
    const st = engine.status();
    expect(st.integrations.find((i) => i.id === 'bad')).toMatchObject({ state: 'error', error: expect.stringMatching(/missing/) });
    expect(st.integrations.find((i) => i.id === 'e1').state).toBe('running');
    expect(st.configErrors[0].file).toMatch(/broken\.json/);
    const pv = await engine.preview('off', { device: 'D' });
    expect(pv.offline).toBe(true);
    expect(pv.publishes[0]).toMatchObject({ topic: 'out/D', payload: { n: 1, v: 1 } });
  });

  it('watchdog health reflects server and state', async () => {
    const { engine } = await startEngine({});
    expect(engine.health()).toMatchObject({ ok: true, state: 'running' });
    await engine.stop();
    engines.length = 0;
    expect(engine.health().ok).toBe(false);
  });
});
