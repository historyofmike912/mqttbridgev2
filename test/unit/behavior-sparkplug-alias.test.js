import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const aliasTable = require('../../lib/behaviors/alias_table');
const { createManualClock } = require('../../lib/clock');
const { JsonStore } = require('../../lib/engine/store');

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };

function fakeApi(role, { params = { group_id: 'G', node_id: 'N' }, store } = {}) {
  const clock = createManualClock(0);
  const events = [];
  const api = {
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    integration: { id: 'i', name: 'I', role },
    params,
    store: store || new JsonStore({ file: null, clock }),
    emit(name, data) { events.push({ name, data }); },
    on() { return () => {}; },
  };
  return { api, events, clock };
}

function msgCtx(type, metrics, { node = 'N', device = '', group = 'G' } = {}) {
  return { t: { group, type, node, device }, topic: `spBv1.0/${group}/${type}/${node}/${device}`, msg: { seq: 0, metrics } };
}

describe('alias_table: host', () => {
  it('learns aliases from DBIRTH and resolves alias-only DDATA in place', async () => {
    const { api, events } = fakeApi('host');
    const a = await aliasTable.create({}, api);
    await a.start();
    await a.beforeInbound({}, msgCtx('DBIRTH', [{ name: 'AHU-1/SAT', alias: 11 }, { name: 'AHU-1/Occ', alias: 12 }], { device: 'D' }));
    const ctx = msgCtx('DDATA', [{ name: null, alias: 11, value: 13.4 }, { name: null, alias: 12, value: true }], { device: 'D' });
    await a.beforeInbound({}, ctx);
    expect(ctx.msg.metrics.map((m) => m.name)).toEqual(['AHU-1/SAT', 'AHU-1/Occ']);
    expect(events).toEqual([]);
  });

  it('aliases are node-scoped: another device of the node resolves the same alias', async () => {
    const { api } = fakeApi('host');
    const a = await aliasTable.create({}, api);
    await a.beforeInbound({}, msgCtx('DBIRTH', [{ name: 'x', alias: 5 }], { device: 'D1' }));
    const ctx = msgCtx('DDATA', [{ name: null, alias: 5 }], { device: 'D2' });
    await a.beforeInbound({}, ctx);
    expect(ctx.msg.metrics[0].name).toBe('x');
    // a different node does not share it
    const other = msgCtx('DDATA', [{ name: null, alias: 5 }], { node: 'M', device: 'D1' });
    await a.beforeInbound({}, other);
    expect(other.msg.metrics[0].name).toBeNull();
  });

  it('scope device keeps per-device tables (NF legacy)', async () => {
    const { api } = fakeApi('host');
    const a = await aliasTable.create({ scope: 'device' }, api);
    await a.beforeInbound({}, msgCtx('DBIRTH', [{ name: 'x', alias: 1 }], { device: 'D1' }));
    await a.beforeInbound({}, msgCtx('DBIRTH', [{ name: 'y', alias: 1 }], { device: 'D2' }));
    const c1 = msgCtx('DDATA', [{ name: null, alias: 1 }], { device: 'D1' });
    const c2 = msgCtx('DDATA', [{ name: null, alias: 1 }], { device: 'D2' });
    await a.beforeInbound({}, c1);
    await a.beforeInbound({}, c2);
    expect([c1.msg.metrics[0].name, c2.msg.metrics[0].name]).toEqual(['x', 'y']);
  });

  it('an unknown alias stays unnamed and emits sparkplug.unknown once per message', async () => {
    const { api, events } = fakeApi('host');
    const a = await aliasTable.create({}, api);
    const ctx = msgCtx('DDATA', [{ name: null, alias: 98 }, { name: null, alias: 99 }], { device: 'D' });
    await a.beforeInbound({ name: 'r1' }, ctx);
    await a.beforeInbound({ name: 'r2' }, ctx);
    expect(ctx.msg.metrics.every((m) => m.name === null)).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'sparkplug.unknown', data: { reason: 'alias', aliases: [98, 99], group: 'G', node: 'N', device: 'D' } });
  });

  it('NBIRTH resets the node table (and its devices)', async () => {
    const { api } = fakeApi('host');
    const a = await aliasTable.create({}, api);
    await a.beforeInbound({}, msgCtx('DBIRTH', [{ name: 'x', alias: 5 }], { device: 'D' }));
    await a.beforeInbound({}, msgCtx('NBIRTH', [{ name: 'bdSeq' }, { name: 'n1', alias: 1 }]));
    expect(a.table('G/N')).toEqual({ 1: 'n1' });
  });

  it('persists tables in the store and restores them', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock });
    const { api } = fakeApi('host', { store });
    const a = await aliasTable.create({}, api);
    await a.beforeInbound({}, msgCtx('DBIRTH', [{ name: 'x', alias: 5 }], { device: 'D' }));
    await settle();
    expect(store.getSync('alias_table')).toEqual({ 'G/N': { 5: 'x' } });
    const b = await aliasTable.create({}, fakeApi('host', { store }).api);
    const ctx = msgCtx('DDATA', [{ name: null, alias: 5 }], { device: 'D' });
    await b.beforeInbound({}, ctx);
    expect(ctx.msg.metrics[0].name).toBe('x');
  });

  it('counts an alias reused for two names within one birth', async () => {
    const { api } = fakeApi('host');
    const a = await aliasTable.create({}, api);
    await a.beforeInbound({}, msgCtx('DBIRTH', [{ name: 'x', alias: 5 }, { name: 'y', alias: 5 }], { device: 'D' }));
    expect(a.status().counters.conflicts).toBe(1);
  });
});

describe('alias_table: edge', () => {
  const pts = (...u) => u.map((uuid) => ({ uuid }));

  it('assigns stable aliases from 1 in birth routes and exposes $spAlias', async () => {
    const { api } = fakeApi('edge');
    const a = await aliasTable.create({}, api);
    const { spAlias } = a.functions();
    await a.beforeRender({ name: 'dbirth' }, { points: pts('u1', 'u2') });
    await a.beforeRender({ name: 'dbirth' }, { points: pts('u2', 'u3') });
    expect([spAlias({ uuid: 'u1' }), spAlias('u2'), spAlias({ uuid: 'u3' })]).toEqual([1, 2, 3]);
    expect(spAlias({ uuid: 'nope' })).toBeUndefined();
  });

  it('does not assign in data routes or dry runs', async () => {
    const { api } = fakeApi('edge');
    const a = await aliasTable.create({}, api);
    await a.beforeRender({ name: 'ddata' }, { points: pts('u1') });
    await a.beforeRender({ name: 'dbirth' }, { points: pts('u1'), dryRun: true });
    expect(a.functions().spAlias('u1')).toBeUndefined();
  });

  it('persists aliases per node and continues numbering after a restart', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock });
    const a = await aliasTable.create({ start: 3 }, fakeApi('edge', { store }).api);
    await a.beforeRender({ name: 'dbirth' }, { points: pts('u1', 'u2') });
    await settle();
    expect(store.getSync('alias_table')).toEqual({ 'G/N': { u1: 3, u2: 4 } });
    const b = await aliasTable.create({ start: 3 }, fakeApi('edge', { store }).api);
    await b.beforeRender({ name: 'dbirth' }, { points: pts('u2', 'u9') });
    expect(b.alias('u1')).toBe(3);
    expect(b.alias('u9')).toBe(5);
  });

  it('resolves alias-only DCMD metrics to point uuids', async () => {
    const { api } = fakeApi('edge');
    const a = await aliasTable.create({}, api);
    await a.beforeRender({ name: 'dbirth' }, { points: pts('u1') });
    const ctx = msgCtx('DCMD', [{ name: null, alias: 1, value: 5 }, { name: 'by-name', alias: null, value: 6 }, { name: null, alias: 77, value: 7 }], { device: 'D' });
    await a.beforeInbound({}, ctx);
    expect(ctx.msg.metrics[0].uuid).toBe('u1');
    expect(ctx.msg.metrics[1].uuid).toBeUndefined();
    expect(ctx.msg.metrics[2].uuid).toBeUndefined();
    expect(a.status().counters.unknown).toBe(1);
  });
});
