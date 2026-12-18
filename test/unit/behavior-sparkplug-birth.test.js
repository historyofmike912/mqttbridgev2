import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const births = require('../../lib/behaviors/birth_certificates');
const { createManualClock } = require('../../lib/clock');
const { JsonStore } = require('../../lib/engine/store');

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function fakeApi(role, { params = {}, groups = [], store } = {}) {
  const clock = createManualClock(1000);
  const published = [];
  const raw = [];
  const reconnects = [];
  const listeners = new Map();
  const state = { groups };
  let inst = null;
  const api = {
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    integration: { id: 'i', name: 'I', role },
    params,
    store: store || new JsonStore({ file: null, clock }),
    protocol: { definition: { codecs: { spb: { type: 'sparkplug_b' } } } },
    groups: () => state.groups,
    // Like the exporter: run beforeRender, honor skip, then "publish".
    publish: async (route, o) => {
      const ctx = { group: o.group || {}, points: o.points || (o.group && o.group.points) || [] };
      const r = inst && inst.beforeRender ? await inst.beforeRender({ name: route }, ctx) : undefined;
      if (r && r.skip) return [];
      published.push({ route, device: ctx.group.device, uuids: ctx.points.map((p) => p.uuid), trigger: o.trigger });
      return [{}];
    },
    publishRaw: async (m) => { raw.push(m); },
    connection: { reconnect: async (r) => { reconnects.push(r); } },
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); return () => {}; },
    emit(name, data) { for (const f of listeners.get(name) || []) f(data); },
  };
  return { api, published, raw, reconnects, clock, state, bind: (i) => { inst = i; } };
}

async function edge(opts = {}, setup = {}) {
  const f = fakeApi('edge', setup);
  const b = await births.create(opts, f.api);
  f.bind(b);
  await b.start();
  return Object.assign(f, { b });
}

const P = (uuid, value = 1) => ({ uuid, value });
const G = (device, ...points) => ({ key: device, device, asset: {}, points });

describe('birth_certificates: edge', () => {
  it('claims the birth and death triggers', async () => {
    const { b } = await edge();
    expect(b.triggers).toEqual(['birth', 'death']);
  });

  it('on connect publishes NBIRTH, then one DBIRTH per device', async () => {
    const { b, published } = await edge({}, { groups: [G('A', P('a1'), P('a2')), G('B', P('b1'))] });
    await b.onConnect();
    expect(published.map((p) => [p.route, p.device])).toEqual([['nbirth', undefined], ['dbirth', 'A'], ['dbirth', 'B']]);
    expect(b.isBorn()).toBe(true);
    expect(b.isBorn('A')).toBe(true);
  });

  it('pages DBIRTH by pageSize (templated option)', async () => {
    const { b, published } = await edge({ pageSize: '{{ params.ps }}' }, { params: { ps: 2 }, groups: [G('A', P('1'), P('2'), P('3'), P('4'), P('5'))] });
    await b.onConnect();
    expect(published.filter((p) => p.route === 'dbirth').map((p) => p.uuids)).toEqual([['1', '2'], ['3', '4'], ['5']]);
  });

  it('skips data before the node is born', async () => {
    const { b } = await edge({}, { groups: [G('A', P('a1'))] });
    expect(await b.beforeRender({ name: 'ddata' }, { group: { device: 'A' }, points: [P('a1')] })).toEqual({ skip: true });
  });

  it('a DDATA for a device without DBIRTH in this generation births it first', async () => {
    const { b, published, state } = await edge({}, { groups: [] });
    await b.onConnect();
    state.groups = [G('A', P('a1'), P('a2'))];
    const r = await b.beforeRender({ name: 'ddata' }, { group: { key: 'A', device: 'A' }, points: [P('a1')] });
    expect(r).toBeUndefined();
    expect(published.map((p) => [p.route, p.device, p.uuids])).toEqual([['nbirth', undefined, []], ['dbirth', 'A', ['a1', 'a2']]]);
    // already born: no second DBIRTH
    await b.beforeRender({ name: 'ddata' }, { group: { key: 'A', device: 'A' }, points: [P('a2')] });
    expect(published.filter((p) => p.route === 'dbirth')).toHaveLength(1);
  });

  it('a new point or a datatype change re-births the device', async () => {
    const { b, published, state } = await edge({}, { groups: [G('A', P('a1', 1))] });
    await b.onConnect();
    state.groups = [G('A', P('a1', 1), P('a2', 2))];
    await b.beforeRender({ name: 'ddata' }, { group: { device: 'A' }, points: [P('a2', 2)] });
    expect(published.filter((p) => p.route === 'dbirth')).toHaveLength(2);
    await b.beforeRender({ name: 'ddata' }, { group: { device: 'A' }, points: [P('a1', 'text')] });
    expect(published.filter((p) => p.route === 'dbirth')).toHaveLength(3);
    // null values never force a rebirth
    await b.beforeRender({ name: 'ddata' }, { group: { device: 'A' }, points: [P('a2', null)] });
    expect(published.filter((p) => p.route === 'dbirth')).toHaveLength(3);
  });

  it('$spDatatype: fixed at DBIRTH, inferred otherwise, configurable', async () => {
    const { b } = await edge({ datatypes: { number: 'Float' } });
    const { spDatatype } = b.functions();
    expect(spDatatype({ uuid: 'x', value: true })).toBe('Boolean');
    expect(spDatatype({ uuid: 'x', value: 1.5 })).toBe('Float');
    expect(spDatatype({ uuid: 'x', value: 's' })).toBe('String');
    expect(spDatatype({ uuid: 'x', value: null })).toBe('Double');
    await b.beforeRender({ name: 'dbirth' }, { points: [{ uuid: 'x', value: 2 }] });
    expect(spDatatype({ uuid: 'x', value: null })).toBe('Float');
    await b.beforeRender({ name: 'dbirth' }, { points: [{ uuid: 'y', value: 2 }], dryRun: true });
    expect(spDatatype('y')).toBe('Double');
  });

  it('NCMD rebirth republishes all births; concurrent requests coalesce', async () => {
    const { b, api, published } = await edge({}, { groups: [G('A', P('a1'))] });
    await b.onConnect();
    published.length = 0;
    api.emit('sparkplug.rebirth', {});
    api.emit('sparkplug.rebirth', {});
    await settle();
    expect(published.map((p) => p.route)).toEqual(['nbirth', 'dbirth', 'nbirth', 'dbirth']);
  });

  it('publishes DDEATH for a device that disappeared since the previous birth', async () => {
    const { b, api, published, state } = await edge({}, { groups: [G('A', P('a1')), G('B', P('b1'))] });
    await b.onConnect();
    state.groups = [G('A', P('a1'))];
    published.length = 0;
    api.emit('sparkplug.rebirth', {});
    await settle();
    expect(published.map((p) => [p.route, p.device])).toEqual([['nbirth', undefined], ['dbirth', 'A'], ['ddeath', 'B']]);
  });

  it('waitForHost: births wait for host.online; host.offline publishes NDEATH and reconnects', async () => {
    const { b, api, published, reconnects } = await edge({ waitForHost: "{{ params.host_id != '' }}" }, { params: { host_id: 'SCADA' }, groups: [G('A', P('a1'))] });
    await b.onConnect();
    expect(published).toEqual([]);
    api.emit('host.online', {});
    await settle();
    expect(published.map((p) => p.route)).toEqual(['nbirth', 'dbirth']);
    api.emit('host.offline', {});
    await settle();
    expect(published.map((p) => p.route)).toEqual(['nbirth', 'dbirth', 'ndeath']);
    expect(reconnects).toHaveLength(1);
    expect(b.isBorn()).toBe(false);
  });

  it('waitForHost with onHostOffline death does not reconnect; without waitForHost host events are ignored', async () => {
    const d = await edge({ waitForHost: true, onHostOffline: 'death' }, { groups: [] });
    d.api.emit('host.online', {});
    await d.b.onConnect();
    d.api.emit('host.offline', {});
    await settle();
    expect(d.published.map((p) => p.route)).toEqual(['nbirth', 'ndeath']);
    expect(d.reconnects).toEqual([]);
    const n = await edge({}, { groups: [] });
    await n.b.onConnect();
    n.api.emit('host.offline', {});
    await settle();
    expect(n.published.map((p) => p.route)).toEqual(['nbirth']);
  });

  it('a new session (also without onDisconnect, e.g. a credential refresh) births again', async () => {
    const { b, published } = await edge({}, { groups: [] });
    await b.onConnect();
    await b.onConnect();
    expect(published.map((p) => p.route)).toEqual(['nbirth', 'nbirth']);
  });

  it('publishes NDEATH on a graceful stop', async () => {
    const { b, published } = await edge({}, { groups: [] });
    await b.onConnect();
    await b.stop();
    expect(published.map((p) => p.route)).toEqual(['nbirth', 'ndeath']);
    const quiet = await edge({}, { groups: [] });
    await quiet.b.stop();
    expect(quiet.published).toEqual([]);
  });

  it('after a disconnect data is skipped until the next birth', async () => {
    const { b } = await edge({}, { groups: [G('A', P('a1'))] });
    await b.onConnect();
    b.onDisconnect('lost');
    expect(await b.beforeRender({ name: 'ddata' }, { group: { device: 'A' }, points: [P('a1')] })).toEqual({ skip: true });
  });
});

// ------------------------------------------------------------------ host

async function host(opts = {}, setup = {}) {
  const f = fakeApi('host', setup);
  const b = await births.create(opts, f.api);
  f.bind(b);
  await b.start();
  return Object.assign(f, { b });
}

const msg = (type, device = '', node = 'N') => ({ t: { group: 'G', type, node, device }, topic: `spBv1.0/G/${type}/${node}`, msg: { seq: 0, metrics: [] } });

describe('birth_certificates: host', () => {
  it('requests a rebirth for data from an unknown node, once per minInterval', async () => {
    const { b, raw, clock } = await host({ minInterval: '10s' });
    b.afterInbound({}, msg('NDATA'));
    b.afterInbound({}, msg('DDATA', 'D'));
    await settle();
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ topic: 'spBv1.0/G/NCMD/N', codec: 'spb', qos: 0, retain: false, payload: { metrics: [{ name: 'Node Control/Rebirth', datatype: 'Boolean', value: true }] } });
    clock.advance(10000);
    b.afterInbound({}, msg('NDATA'));
    await settle();
    expect(raw).toHaveLength(2);
  });

  it('tracks births: known nodes and devices raise nothing; an unknown device does', async () => {
    const { b, raw } = await host();
    b.afterInbound({}, msg('NBIRTH'));
    b.afterInbound({}, msg('DBIRTH', 'D'));
    b.afterInbound({}, msg('DDATA', 'D'));
    b.afterInbound({}, msg('NDATA'));
    await settle();
    expect(raw).toEqual([]);
    b.afterInbound({}, msg('DDATA', 'X'));
    await settle();
    expect(raw).toHaveLength(1);
  });

  it('DDEATH forgets the device, NDEATH the node', async () => {
    const { b, raw, clock } = await host({ minInterval: 0 });
    b.afterInbound({}, msg('NBIRTH'));
    b.afterInbound({}, msg('DBIRTH', 'D'));
    b.afterInbound({}, msg('DDEATH', 'D'));
    b.afterInbound({}, msg('DDATA', 'D'));
    await settle();
    expect(raw).toHaveLength(1);
    clock.advance(1);
    b.afterInbound({}, msg('NDEATH'));
    b.afterInbound({}, msg('NDATA'));
    await settle();
    expect(raw).toHaveLength(2);
  });

  it('a seq gap requests a rebirth after the reorder timeout unless it is filled', async () => {
    const { b, api, raw, clock } = await host({ reorderTimeout: '2s' });
    b.afterInbound({}, msg('NBIRTH'));
    api.emit('sparkplug.seq_gap', { group: 'G', node: 'N', expected: 2, got: 4 });
    clock.advance(1500);
    api.emit('sparkplug.seq_ok', { group: 'G', node: 'N' });
    clock.advance(5000);
    await settle();
    expect(raw).toEqual([]);
    api.emit('sparkplug.seq_gap', { group: 'G', node: 'N', expected: 5, got: 7 });
    clock.advance(2000);
    await settle();
    expect(raw).toHaveLength(1);
    expect(b.status().recent.at(-1)).toMatchObject({ kind: 'rebirth_request', reason: 'seq gap (reorder timeout)' });
  });

  it('reorderTimeout 0 requests at once (templated from a duration param in ms)', async () => {
    const { api, raw } = await host({ reorderTimeout: '{{ params.reorder_timeout }}' }, { params: { reorder_timeout: 0 } });
    api.emit('sparkplug.seq_gap', { group: 'G', node: 'N' });
    await settle();
    expect(raw).toHaveLength(1);
  });

  it('an unknown alias requests a rebirth; requestOnUnknown false does not', async () => {
    const a = await host();
    a.api.emit('sparkplug.unknown', { reason: 'alias', group: 'G', node: 'N', device: 'D' });
    await settle();
    expect(a.raw).toHaveLength(1);
    const q = await host({ requestOnUnknown: false });
    q.api.emit('sparkplug.unknown', { reason: 'alias', group: 'G', node: 'N' });
    q.b.afterInbound({}, msg('NDATA'));
    await settle();
    expect(q.raw).toEqual([]);
  });

  it('rebirth topic, metric and codec are configurable', async () => {
    const { api, raw } = await host({ rebirth: { topic: 'x/{group}/{node}', metric: 'Rebirth', codec: 'other', qos: 1 } });
    api.emit('sparkplug.unknown', { group: 'G', node: 'N' });
    await settle();
    expect(raw[0]).toMatchObject({ topic: 'x/G/N', codec: 'other', qos: 1, payload: { metrics: [{ name: 'Rebirth' }] } });
  });

  it('processes a message once when several routes match it', async () => {
    const { b, raw } = await host();
    const m = msg('NDATA');
    b.afterInbound({ name: 'a' }, m);
    b.afterInbound({ name: 'b' }, m);
    await settle();
    expect(b.status().counters.requests).toBe(1);
    expect(raw).toHaveLength(1);
  });

  it('can be seeded with known nodes from the store', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock, initial: { birth_certificates: { nodes: { 'G/N': { devices: ['D'] } } } } });
    const { b, raw } = await host({}, { store });
    b.afterInbound({}, msg('DDATA', 'D'));
    await settle();
    expect(raw).toEqual([]);
  });
});
