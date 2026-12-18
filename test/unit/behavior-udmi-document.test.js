import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const documentB = require('../../lib/behaviors/document');
const { applyPatch } = documentB;
const { createManualClock } = require('../../lib/clock');
const { JsonStore } = require('../../lib/engine/store');
const template = require('../../lib/template');

const DELETE = Symbol.for('nf-mqtt-bridge.template.delete');
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const T0 = 1728400000000;

function setup({ documents, groups = [], params = {}, connected = true, store, render } = {}) {
  const clock = createManualClock(T0);
  const listeners = new Map();
  const published = [];
  const raw = [];
  const st = store || new JsonStore({ file: null, clock });
  const api = {
    clock,
    store: st,
    params,
    template,
    integration: { id: 'it', role: 'edge' },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    connection: { stats: () => ({ state: connected ? 'connected' : 'stopped' }) },
    groups: () => groups,
    publish: async (route, o) => { published.push({ at: clock.now(), route, key: o.group.key, device: o.group.device, reason: o.event && o.event.reason, trigger: o.trigger }); },
    publishRaw: async (m) => { raw.push(Object.assign({ at: clock.now() }, m)); },
    render,
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return () => listeners.get(name).delete(fn); },
    emit(name, d) { for (const fn of listeners.get(name) || []) fn(d, name); },
  };
  const b = documentB.create({ documents }, api);
  return { b, api, clock, published, raw, store: st, listeners };
}

describe('document: applyPatch', () => {
  it('merges objects key by key, replaces scalars and arrays', () => {
    const doc = { a: 1, b: { c: 2, d: [1, 2] }, e: 'x' };
    expect(applyPatch(doc, { b: { d: [3], f: true }, e: 'y' })).toEqual({ a: 1, b: { c: 2, d: [3], f: true }, e: 'y' });
    expect(doc).toEqual({ a: 1, b: { c: 2, d: [1, 2] }, e: 'x' }); // not mutated
  });
  it('removes keys marked with the DELETE sentinel or the "$delete" literal', () => {
    const doc = { pointset: { points: { a: { set_value: 1 }, b: { set_value: 2 } }, set_value_expiry: 'x' } };
    const out = applyPatch(doc, { pointset: { set_value_expiry: DELETE, points: { a: { set_value: '$delete' } } } });
    expect(out).toEqual({ pointset: { points: { a: {}, b: { set_value: 2 } } } });
  });
  it('pruneEmpty drops objects left empty', () => {
    const out = applyPatch({ p: { a: { v: 1 } } }, { p: { a: { v: DELETE } } }, { pruneEmpty: true });
    expect(out).toEqual({});
  });
  it('a DELETE patch at the root yields undefined; undefined keys are ignored', () => {
    expect(applyPatch({ a: 1 }, DELETE)).toBeUndefined();
    expect(applyPatch({ a: 1 }, { a: undefined, b: 2 })).toEqual({ a: 1, b: 2 });
  });
});

describe('document: options', () => {
  it('requires route or topic for each document', () => {
    expect(() => setup({ documents: { x: {} } })).toThrow(/route or topic/);
  });
  it('exports an optionsSchema', () => {
    expect(documentB.optionsSchema.properties.documents).toBeTruthy();
    expect(documentB.roles).toEqual(['host', 'edge']);
  });
});

describe('document: route mode (UDMI device state)', () => {
  const groups = [{ key: 'AHU-1', device: 'AHU-1', points: [{ uuid: 'u1' }] }, { key: 'AHU-2', device: 'AHU-2', points: [{ uuid: 'u2' }] }];

  it('republishes every group on connect', async () => {
    const { b, published } = setup({ documents: { state: { route: 'state' } }, groups });
    await b.start();
    await b.onConnect();
    await settle();
    expect(published.map((p) => [p.route, p.key, p.reason])).toEqual([['state', 'AHU-1', 'connect'], ['state', 'AHU-2', 'connect']]);
  });

  it('publishes at most once per minInterval, coalescing triggers in between', async () => {
    const { b, api, clock, published } = setup({ documents: { state: { route: 'state', minInterval: '1s', on: ['config.applied', 'writeback.state'] } }, groups });
    await b.start();
    api.emit('config.applied', { device: 'AHU-1' });
    await settle();
    expect(published).toHaveLength(1);
    api.emit('writeback.state', { device: 'AHU-1', value_state: 'updating' });
    api.emit('writeback.state', { device: 'AHU-1', value_state: 'applied' });
    await settle();
    expect(published).toHaveLength(1);
    clock.advance(999); await settle();
    expect(published).toHaveLength(1);
    clock.advance(1); await settle();
    expect(published).toHaveLength(2);
    expect(published[1]).toMatchObject({ key: 'AHU-1', at: T0 + 1000 });
    expect(b.status().counters.coalesced).toBe(1);
  });

  it('keys are independent; an event without a key republishes every key', async () => {
    const { b, api, published } = setup({ documents: { state: { route: 'state', on: ['config.applied', 'refresh'] } }, groups });
    await b.start();
    api.emit('config.applied', { device: 'AHU-2' });
    api.emit('config.applied', { device: 'AHU-1' });
    await settle();
    expect(published.map((p) => p.key).sort()).toEqual(['AHU-1', 'AHU-2']);
    published.length = 0;
    api.emit('refresh', {});
    await settle();
    expect(published).toHaveLength(0); // within minInterval: queued
  });

  it('an `on` map computes the key per event; empty skips', async () => {
    const { b, api, published } = setup({
      documents: { gw: { route: 'gw', on: { 'config.applied': "{{ event.gateway ? integration.id : '' }}" } } },
      groups: [{ key: 'it', points: [] }],
    });
    await b.start();
    api.emit('config.applied', { device: 'AHU-1', gateway: false });
    await settle();
    expect(published).toHaveLength(0);
    api.emit('config.applied', { device: 'GW', gateway: true });
    await settle();
    expect(published.map((p) => p.key)).toEqual(['it']);
  });

  it('debounce delays the first publish', async () => {
    const { b, api, clock, published } = setup({ documents: { state: { route: 'state', debounce: '200ms', on: ['x'] } }, groups });
    await b.start();
    api.emit('x', { device: 'AHU-1' });
    await settle();
    expect(published).toHaveLength(0);
    clock.advance(200); await settle();
    expect(published).toHaveLength(1);
  });

  it('interval from a params template republishes every key', async () => {
    const { b, clock, published } = setup({ documents: { state: { route: 'state', interval: '{{ params.state_interval }}', onConnect: false } }, groups, params: { state_interval: 60000 } });
    await b.start();
    clock.advance(60000); await settle();
    expect(published.map((p) => p.reason)).toEqual(['interval', 'interval']);
  });

  it('onChange re-renders on point updates and publishes only when the payload (minus timestamp) changed', async () => {
    let operational = true;
    let n = 0;
    const render = async () => [{ payload: { timestamp: `t${n++}`, system: { operation: { operational } } } }];
    const { b, api, clock, published } = setup({ documents: { state: { route: 'state', onChange: true, onConnect: false } }, groups, render });
    await b.start();
    api.emit('points:update', { uuid: 'u1', view: { uuid: 'u1', device: 'AHU-1' } });
    clock.advance(500); await settle();
    expect(published).toHaveLength(0); // first render is the baseline
    api.emit('points:update', { uuid: 'u1', view: { uuid: 'u1', device: 'AHU-1' } });
    clock.advance(500); await settle();
    expect(published).toHaveLength(0); // only the timestamp differs
    operational = false;
    clock.advance(5000);
    api.emit('points:update', { uuid: 'u1', view: { uuid: 'u1', device: 'AHU-1' } });
    await settle();
    expect(published).toHaveLength(0); // still inside the change window
    clock.advance(500); await settle();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ key: 'AHU-1', reason: 'change' });
  });

  it('onChange renders each changed key once per change window, however many of its points updated', async () => {
    const groups2 = [{ key: 'AHU-1', device: 'AHU-1', points: [{ uuid: 'u1' }, { uuid: 'u3' }] }, { key: 'AHU-2', device: 'AHU-2', points: [{ uuid: 'u2' }] }];
    const rendered = [];
    const render = async (route, input) => { rendered.push(input.group.key); return [{ payload: { n: rendered.length } }]; };
    const { b, api, clock } = setup({ documents: { state: { route: 'state', onChange: true, onConnect: false, changeWindow: '1s' } }, groups: groups2, render });
    await b.start();
    for (const u of ['u1', 'u3', 'u1', 'u2', 'u3']) api.emit('points:update', { uuid: u, view: { uuid: u } });
    clock.advance(999); await settle();
    expect(rendered).toEqual([]);
    clock.advance(1); await settle();
    expect(rendered.sort()).toEqual(['AHU-1', 'AHU-2']);
  });

  it('beforeRender binds the stored document for the group and does not mutate state', async () => {
    const { b } = setup({ documents: { state: { route: 'state' } }, groups });
    await b.start();
    await b.set('state', 'AHU-1', { custom: 1 });
    expect(b.beforeRender({ name: 'state' }, { group: { key: 'AHU-1' }, dryRun: true })).toEqual({ vars: { document: { custom: 1 } } });
    expect(b.beforeRender({ name: 'state' }, { group: { key: 'AHU-9' } })).toEqual({ vars: { document: {} } });
    expect(b.beforeRender({ name: 'other' }, { group: { key: 'AHU-1' } })).toBeUndefined();
    expect(b.status().counters.published).toBe(0);
  });

  it('stop cancels pending timers', async () => {
    const { b, api, clock, published } = setup({ documents: { state: { route: 'state', on: ['x'] } }, groups });
    await b.start();
    api.emit('x', { device: 'AHU-1' });
    api.emit('x', { device: 'AHU-1' });
    await settle();
    await b.stop();
    clock.advance(5000); await settle();
    expect(published).toHaveLength(1);
  });
});

describe('document: topic mode (UDMI backend config)', () => {
  const documents = {
    config: {
      topic: '/r/{{ point.attrs.udmi_registry }}/d/{{ point.attrs.udmi_device_id }}/config',
      qos: 1,
      retain: true,
      minInterval: 0,
      base: { pointset: { sample_rate_sec: '{{ params.rate }}' } },
      stamp: { version: '1.5.2', timestamp: '{{ $ts(now) }}' },
    },
  };
  const w = (name, value, relinquish = false) => ({ point: { uuid: name, attrs: { udmi_registry: 'R', udmi_device_id: 'D', udmi_point_name: name } }, value, relinquish });

  it('applies document.patch and republishes the whole document, retained', async () => {
    const { b, api, raw } = setup({ documents, params: { rate: 60 } });
    await b.start();
    api.emit('document.patch', { document: 'config', key: 'R/D', patch: { pointset: { points: { sp1: { set_value: 20 } } } }, writes: [w('sp1', 20)] });
    await settle();
    api.emit('document.patch', { document: 'config', key: 'R/D', patch: { pointset: { points: { sp2: { set_value: 5 } } } }, writes: [w('sp2', 5)] });
    await settle();
    expect(raw).toHaveLength(2);
    expect(raw[1]).toMatchObject({ topic: '/r/R/d/D/config', qos: 1, retain: true });
    expect(raw[1].payload).toEqual({
      pointset: { sample_rate_sec: 60, points: { sp1: { set_value: 20 }, sp2: { set_value: 5 } } },
      version: '1.5.2',
      timestamp: '2024-10-08T15:06:40.000Z',
    });
    // relinquish removes only that point's set_value
    api.emit('document.patch', { document: 'config', key: 'R/D', patch: { pointset: { points: { sp1: { set_value: DELETE } } } }, writes: [w('sp1', null, true)] });
    await settle();
    expect(raw[2].payload.pointset.points).toEqual({ sp1: {}, sp2: { set_value: 5 } });
  });

  it('persists documents and topics in the store and restores them on start', async () => {
    const one = setup({ documents });
    await one.b.start();
    await one.b.patch('config', 'R/D', { pointset: { points: { a: { set_value: 1 } } } }, { writes: [w('a', 1)] });
    await settle();
    await one.b.stop();
    const saved = await one.store.get('document');
    expect(saved.config['R/D']).toMatchObject({ topic: '/r/R/d/D/config', doc: { pointset: { points: { a: { set_value: 1 } } } } });

    const two = setup({ documents, store: one.store });
    await two.b.start();
    expect(two.b.get('config', 'R/D')).toEqual({ pointset: { points: { a: { set_value: 1 } } } });
    await two.b.onConnect();
    await settle();
    expect(two.raw.map((m) => m.topic)).toEqual(['/r/R/d/D/config']);
  });

  it('document.set replaces a document; document.publish forces a republish', async () => {
    const { b, api, raw } = setup({ documents });
    await b.start();
    api.emit('document.set', { document: 'config', key: 'R/D', doc: { system: { min_loglevel: 100 } }, topic: '/r/R/d/D/config' });
    await settle();
    expect(raw).toHaveLength(1);
    expect(raw[0].payload.system).toEqual({ min_loglevel: 100 });
    api.emit('document.publish', { document: 'config' });
    await settle();
    expect(raw).toHaveLength(2);
  });

  it('ignores patches for unknown documents and reports status', async () => {
    const { b, api, raw } = setup({ documents });
    await b.start();
    api.emit('document.patch', { document: 'nope', key: 'x', patch: { a: 1 } });
    await settle();
    expect(raw).toHaveLength(0);
    const st = b.status();
    expect(st.documents.config.mode).toBe('topic');
  });

  it('exposes $document() and documents vars', async () => {
    const { b } = setup({ documents });
    await b.start();
    await b.set('config', 'R/D', { x: 1 }, { topic: '/t' });
    expect(b.functions().document('config', 'R/D')).toEqual({ x: 1 });
    expect(b.vars().documents.config['R/D']).toEqual({ x: 1 });
    expect(await b.render('config', 'R/D')).toMatchObject({ x: 1, version: '1.5.2' });
  });
});
