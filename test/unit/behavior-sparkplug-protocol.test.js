// End-to-end tests of protocols/sparkplug-b.yaml (+ the NF legacy profile) through a real
// Integration: the Sparkplug behaviors, the in-memory NF fake, a recording connection and a
// manual clock. Covers the multi-message flows that single-message fixtures cannot.
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { Integration } = require('../../lib/engine/integration');
const { RecordingConnection } = require('../../lib/engine/recording-connection');
const { JsonStore } = require('../../lib/engine/store');
const { createManualClock } = require('../../lib/clock');
const { ProtocolRegistry } = require('../../lib/protocol');
const nfFake = require('../../lib/nf/fake');
const codecs = require('../../lib/codecs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = 1728400000000;
const spb = codecs.create({ type: 'sparkplug_b', compression: 'auto' });
const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

let registry;
beforeAll(async () => {
  registry = new ProtocolRegistry({ dirs: [path.join(ROOT, 'protocols')] });
  await registry.load();
});

async function setup(role, { params = {}, protocol = 'sparkplug-b', points = [], config = {} } = {}) {
  const clock = createManualClock(NOW);
  const nf = nfFake.create({ clock });
  for (const p of points) nf.addPoint(p);
  const conn = new RecordingConnection({ clock, connected: false });
  const store = new JsonStore({ file: null, clock });
  const integ = new Integration({
    config: Object.assign({ id: 'sp', name: 'SP', role, connection: 'c', params }, config),
    protocol: registry.get(protocol),
    connection: conn,
    nf,
    clock,
    store,
    registry,
  });
  await integ.start();
  const sent = () => conn.published.map((m) => ({ topic: m.topic, opts: m.opts, tree: decode(m.topic, m.payload) }));
  return { integ, nf, conn, clock, store, sent };
}

function decode(topic, buf) {
  try { return spb.decode(buf, { topic }); } catch (e) { return { error: e.message }; }
}

const deliver = async (conn, topic, tree, codec = spb) => {
  conn.emit('message', topic, codec.encode(tree, { topic }), {});
  await settle();
};

const metric = (tree, name) => tree.metrics.find((m) => m.name === name);

// ================================================================== host

describe('sparkplug-b host role', () => {
  it('publishes STATE online after connect, with an offline Will of the same timestamp', async () => {
    const { conn, sent } = await setup('host', { params: { group_id: 'G', host_id: 'SCADA' } });
    await conn.start();
    await settle();
    const will = JSON.parse(conn.will.payload.toString());
    expect(conn.will).toMatchObject({ topic: 'spBv1.0/STATE/SCADA', qos: 1, retain: true });
    expect(will.online).toBe(false);
    const st = sent().find((m) => m.topic === 'spBv1.0/STATE/SCADA');
    expect(st.tree).toEqual({ online: true, timestamp: will.timestamp });
    expect(st.opts).toMatchObject({ retain: true, qos: 1 });
    expect(conn.subscribed.map((s) => s.filter).sort()).toEqual(['spBv1.0/G/#', 'spBv1.0/STATE/SCADA']);
  });

  it('NBIRTH → DBIRTH (aliases) → alias-only DDATA ingests values without a rebirth request', async () => {
    const { conn, nf, sent, integ } = await setup('host', { params: { group_id: 'G' } });
    await conn.start();
    await deliver(conn, 'spBv1.0/G/NBIRTH/N', { timestamp: NOW, seq: 0, metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: 1 }, { name: 'Node Control/Rebirth', datatype: 'Boolean', value: false }] });
    await deliver(conn, 'spBv1.0/G/DBIRTH/N/D', { timestamp: NOW, seq: 1, metrics: [{ name: 'SAT', alias: 11, datatype: 'Float', value: 13.2, properties: { engUnit: '°C' } }] });
    await deliver(conn, 'spBv1.0/G/DDATA/N/D', { timestamp: NOW + 1000, seq: 2, metrics: [{ alias: 11, datatype: 'Float', value: 13.6, timestamp: NOW + 900 }] });
    const p = await nf.points.query({ field: { property: 'metric_name', text: 'SAT' } });
    expect(p).toHaveLength(1);
    expect(p[0].value).toBe(13.6);
    expect(p[0].units).toBe('DEGREES_CELSIUS');
    expect(nf.history(p[0].uuid).map((h) => h.value)).toEqual([13.2, 13.6]);
    expect(sent().filter((m) => m.topic.includes('/NCMD/'))).toEqual([]);
    expect(integ.status().behaviors.sequence.counters.gaps).toBe(0);
  });

  it('a seq gap that is not filled within the reorder timeout requests a rebirth; a filled one does not', async () => {
    const { conn, clock, sent } = await setup('host', { params: { group_id: 'G', reorder_timeout: '2s' } });
    await conn.start();
    await deliver(conn, 'spBv1.0/G/NBIRTH/N', { timestamp: NOW, seq: 0, metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: 1 }] });
    await deliver(conn, 'spBv1.0/G/NDATA/N', { timestamp: NOW, seq: 2, metrics: [{ name: 'x', datatype: 'Double', value: 1 }] });
    await deliver(conn, 'spBv1.0/G/NDATA/N', { timestamp: NOW, seq: 1, metrics: [{ name: 'x', datatype: 'Double', value: 2 }] });
    clock.advance(5000);
    await settle();
    expect(sent().filter((m) => m.topic === 'spBv1.0/G/NCMD/N')).toEqual([]);
    await deliver(conn, 'spBv1.0/G/NDATA/N', { timestamp: NOW, seq: 9, metrics: [{ name: 'x', datatype: 'Double', value: 3 }] });
    clock.advance(1999);
    await settle();
    expect(sent().filter((m) => m.topic === 'spBv1.0/G/NCMD/N')).toEqual([]);
    clock.advance(1);
    await settle();
    const req = sent().filter((m) => m.topic === 'spBv1.0/G/NCMD/N');
    expect(req).toHaveLength(1);
    expect(metric(req[0].tree, 'Node Control/Rebirth')).toMatchObject({ datatype_name: 'Boolean', value: true });
  });

  it('ignores an NDEATH with a stale bdSeq and marks the node stale on the current one', async () => {
    const { conn, nf } = await setup('host', { params: { group_id: 'G' } });
    await conn.start();
    await deliver(conn, 'spBv1.0/G/NBIRTH/N', { timestamp: NOW, seq: 0, metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: 7 }, { name: 'n', datatype: 'Double', value: 1 }] });
    await deliver(conn, 'spBv1.0/G/DBIRTH/N/D', { timestamp: NOW, seq: 1, metrics: [{ name: 'd', alias: 1, datatype: 'Double', value: 2 }] });
    await deliver(conn, 'spBv1.0/G/NDEATH/N', { timestamp: NOW, metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: 6 }] });
    expect(nf.calls.markStale || []).toEqual([]);
    await deliver(conn, 'spBv1.0/G/NDEATH/N', { timestamp: NOW, metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: 7 }] });
    expect(nf.calls.markStale).toHaveLength(1);
    expect(nf.calls.markStale[0].uuids).toHaveLength(2);
  });

  it('an NF write is published as DCMD and confirmed by the echoed DDATA value', async () => {
    const { conn, integ, sent } = await setup('host', { params: { group_id: 'G' } });
    await conn.start();
    await deliver(conn, 'spBv1.0/G/NBIRTH/N', { timestamp: NOW, seq: 0, metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: 1 }] });
    await deliver(conn, 'spBv1.0/G/DBIRTH/N/D', { timestamp: NOW, seq: 1, metrics: [{ name: 'SP', alias: 3, datatype: 'Float', value: 20 }] });
    const uuid = [...integ.router.pointsByUuid.values()].find((r) => r.attrs.metric_name === 'SP').uuid;
    const pending = integ.handleDriverWrites([{ uuid, value: 21.5 }]);
    await settle();
    const dcmd = sent().find((m) => m.topic === 'spBv1.0/G/DCMD/N/D');
    expect(dcmd.tree.metrics).toEqual([expect.objectContaining({ name: 'SP', datatype_name: 'Float', value: 21.5 })]);
    await deliver(conn, 'spBv1.0/G/DDATA/N/D', { timestamp: NOW, seq: 2, metrics: [{ alias: 3, datatype: 'Float', value: 21.5 }] });
    expect(await pending).toEqual([]);
  });

  it('an unconfirmed write fails after the confirm timeout', async () => {
    const { conn, integ, clock } = await setup('host', { params: { group_id: 'G' } });
    await conn.start();
    await deliver(conn, 'spBv1.0/G/NBIRTH/N', { timestamp: NOW, seq: 0, metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: 1 }, { name: 'Mode', datatype: 'String', value: 'a' }] });
    const uuid = [...integ.router.pointsByUuid.values()].find((r) => r.attrs.metric_name === 'Mode').uuid;
    const pending = integ.handleDriverWrites([{ uuid, value: 'b' }]);
    await settle();
    clock.advance(10000);
    const errs = await pending;
    expect(errs).toHaveLength(1);
    expect(errs[0].message).toMatch(/not confirmed/);
  });
});

// ================================================================== edge

const POINTS = [
  { uuid: '00000000-0000-4000-8000-000000000001', name: 'AHU-1 SAT', layer: 'hpl:bacnet:1', attrs: { device_id: 'AHU-1' }, value: 13.4, units: 'DEGREES_CELSIUS', writable: true },
  { uuid: '00000000-0000-4000-8000-000000000002', name: 'AHU-1 SP', layer: 'hpl:bacnet:1', attrs: { device_id: 'AHU-1' }, value: 20, writable: true },
  { uuid: '00000000-0000-4000-8000-000000000003', name: 'VAV-2 Flow', layer: 'hpl:bacnet:1', attrs: { device_id: 'VAV-2' }, value: 300, writable: false },
];
const EDGE = { params: { group_id: 'G', node_id: 'N' }, points: POINTS, config: { select: { query: { field: { property: 'device_id', exists: true } } } } };

describe('sparkplug-b edge role', () => {
  it('registers the NDEATH Will, then publishes NBIRTH and DBIRTHs with aliases, values and a shared seq', async () => {
    const { conn, sent } = await setup('edge', EDGE);
    await conn.start();
    await settle();
    const will = decode(conn.will.topic, conn.will.payload);
    expect(conn.will.topic).toBe('spBv1.0/G/NDEATH/N');
    const out = sent();
    expect(out.map((m) => m.topic)).toEqual(['spBv1.0/G/NBIRTH/N', 'spBv1.0/G/DBIRTH/N/AHU-1', 'spBv1.0/G/DBIRTH/N/VAV-2']);
    const nb = out[0].tree;
    expect(nb.seq).toBe(0);
    expect(metric(nb, 'bdSeq')).toMatchObject({ datatype_name: 'UInt64', value: metric(will, 'bdSeq').value });
    expect(metric(nb, 'Node Control/Rebirth').value).toBe(false);
    expect(out[1].tree.seq).toBe(1);
    expect(out[2].tree.seq).toBe(2);
    expect(metric(out[1].tree, 'AHU-1 SAT')).toMatchObject({ alias: 1, datatype_name: 'Double', value: 13.4, properties: { engUnit: '°C' } });
    const aliases = [...out[1].tree.metrics, ...out[2].tree.metrics].map((m) => m.alias);
    expect(new Set(aliases).size).toBe(3);
    expect(conn.subscribed.map((s) => s.filter).sort()).toEqual(['spBv1.0/G/DCMD/N/+', 'spBv1.0/G/NCMD/N', 'spBv1.0/STATE/+']);
  });

  it('a point update is published as alias-only DDATA with the next seq', async () => {
    const { conn, nf, clock, sent } = await setup('edge', EDGE);
    await conn.start();
    await settle();
    nf.emitUpdate(POINTS[0].uuid, 14.1, NOW + 500);
    await settle();
    clock.advance(1000);
    await settle();
    const dd = sent().filter((m) => m.topic.includes('/DDATA/'));
    expect(dd).toHaveLength(1);
    expect(dd[0].topic).toBe('spBv1.0/G/DDATA/N/AHU-1');
    expect(dd[0].tree.seq).toBe(3);
    // The changed point, alias-only. (The scheduler's COV state does not know the values sent
    // in DBIRTH, so the first DDATA of a device may also repeat unchanged points.)
    expect(dd[0].tree.metrics).toContainEqual(expect.objectContaining({ name: null, alias: 1, value: 14.1, datatype_name: 'Double' }));
    expect(dd[0].tree.metrics.every((m) => m.name === null && m.alias > 0)).toBe(true);
  });

  it('a DCMD by alias or by name becomes an NF command write', async () => {
    const { conn, nf } = await setup('edge', EDGE);
    await conn.start();
    await settle();
    const before = (nf.calls.write || []).length;
    await deliver(conn, 'spBv1.0/G/DCMD/N/AHU-1', { timestamp: NOW, metrics: [{ alias: 2, datatype: 'Double', value: 22 }] });
    await settle();
    const writes = (nf.calls.write || []).slice(before).flatMap((c) => c.writes || []);
    expect(writes).toEqual([expect.objectContaining({ uuid: POINTS[1].uuid, value: 22 })]);
    await deliver(conn, 'spBv1.0/G/DCMD/N/AHU-1', { timestamp: NOW, metrics: [{ name: 'AHU-1 SP', datatype: 'Double', value: 23 }] });
    await settle();
    const all = (nf.calls.write || []).slice(before).flatMap((c) => c.writes || []);
    expect(all.map((w) => w.value)).toEqual([22, 23]);
  });

  it('NCMD rebirth republishes NBIRTH (seq 0, same bdSeq) and every DBIRTH', async () => {
    const { conn, sent } = await setup('edge', EDGE);
    await conn.start();
    await settle();
    const n = sent().length;
    await deliver(conn, 'spBv1.0/G/NCMD/N', { timestamp: NOW, metrics: [{ name: 'Node Control/Rebirth', datatype: 'Boolean', value: true }] });
    await settle();
    const again = sent().slice(n);
    expect(again.map((m) => m.topic)).toEqual(['spBv1.0/G/NBIRTH/N', 'spBv1.0/G/DBIRTH/N/AHU-1', 'spBv1.0/G/DBIRTH/N/VAV-2']);
    expect(again[0].tree.seq).toBe(0);
    expect(metric(again[0].tree, 'bdSeq').value).toBe(metric(sent()[0].tree, 'bdSeq').value);
  });

  it('a reconnect moves to the next bdSeq in both the Will and the NBIRTH', async () => {
    const { conn, sent } = await setup('edge', EDGE);
    await conn.start();
    await settle();
    const first = metric(sent()[0].tree, 'bdSeq').value;
    // as the real connection does: the Will is refreshed by the beforeConnect hook, before CONNECT
    await conn.reconnect();
    await settle();
    const nbirths = sent().filter((m) => m.topic.endsWith('/NBIRTH/N'));
    const last = metric(nbirths[nbirths.length - 1].tree, 'bdSeq').value;
    expect(last).toBe((first + 1) % 256);
    expect(metric(decode(conn.will.topic, conn.will.payload), 'bdSeq').value).toBe(last);
  });

  it('publishes NDEATH with the session bdSeq on a graceful stop', async () => {
    const { conn, integ, sent } = await setup('edge', EDGE);
    await conn.start();
    await settle();
    await integ.stop();
    const nd = sent().filter((m) => m.topic === 'spBv1.0/G/NDEATH/N');
    expect(nd).toHaveLength(1);
    expect(metric(nd[0].tree, 'bdSeq').value).toBe(metric(sent()[0].tree, 'bdSeq').value);
  });

  it('with a primary host: waits for STATE online, NDEATH + reconnect when it goes offline', async () => {
    const { conn, sent } = await setup('edge', Object.assign({}, EDGE, { params: { group_id: 'G', node_id: 'N', host_id: 'SCADA' } }));
    await conn.start();
    await settle();
    expect(sent()).toEqual([]);
    await deliver(conn, 'spBv1.0/STATE/SCADA', { online: true, timestamp: NOW });
    expect(sent().map((m) => m.topic)[0]).toBe('spBv1.0/G/NBIRTH/N');
    const n = sent().length;
    await deliver(conn, 'spBv1.0/STATE/SCADA', { online: false, timestamp: NOW + 1 });
    await settle();
    expect(sent().slice(n).map((m) => m.topic)).toEqual(['spBv1.0/G/NDEATH/N']);
    // reconnected: the new session waits for STATE again
    await deliver(conn, 'spBv1.0/STATE/SCADA', { online: true, timestamp: NOW + 2 });
    const nb = sent().filter((m) => m.topic.endsWith('/NBIRTH/N'));
    expect(nb).toHaveLength(2);
    expect(metric(nb[1].tree, 'bdSeq').value).toBe((metric(nb[0].tree, 'bdSeq').value + 1) % 256);
  });
});

describe('sparkplug-b-nf-legacy edge role', () => {
  it('publishes gzip payloads with uuid metric names, Int64 bdSeq and aliases from 3', async () => {
    const { conn } = await setup('edge', Object.assign({}, EDGE, { protocol: 'sparkplug-b-nf-legacy' }));
    await conn.start();
    await settle();
    const [nb, db] = conn.published;
    expect(nb.payload[0]).toBe(0x1f);
    expect(nb.payload[1]).toBe(0x8b);
    const nbt = decode(nb.topic, nb.payload);
    expect(metric(nbt, 'bdSeq').datatype_name).toBe('Int64');
    expect(metric(nbt, 'Device Name')).toMatchObject({ alias: 1, value: 'Test Node Device' });
    const dbt = decode(db.topic, db.payload);
    expect(dbt.metrics[0]).toMatchObject({ name: POINTS[0].uuid, alias: 3 });
    expect(dbt.metrics[0].properties).toMatchObject({ uuid: POINTS[0].uuid, name: 'AHU-1 SAT' });
  });
});
