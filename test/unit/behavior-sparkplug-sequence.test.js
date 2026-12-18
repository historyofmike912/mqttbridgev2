import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const sequence = require('../../lib/behaviors/sequence');
const { createManualClock } = require('../../lib/clock');
const { JsonStore } = require('../../lib/engine/store');

function fakeApi(role, { params = {}, store } = {}) {
  const clock = createManualClock(1000);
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

/** Merge beforeRender vars the way the engine does (Object.assign). */
function render(inst, name, ctx = {}) {
  const r = inst.beforeRender({ name }, ctx);
  const out = {};
  if (r && r.vars) Object.assign(out, r.vars);
  return out.seq;
}

function inbound(type, seq, { node = 'N', device = '', group = 'G', msg } = {}) {
  return { t: { group, type, node, device }, topic: `spBv1.0/${group}/${type}/${node}${device ? '/' + device : ''}`, msg: msg || { seq, metrics: [] } };
}

describe('sequence: edge', () => {
  it('allocates 0..255 and wraps', async () => {
    const { api } = fakeApi('edge');
    const s = await sequence.create({}, api);
    expect(render(s, 'nbirth')).toBe(0);
    const seen = [];
    for (let i = 0; i < 300; i++) seen.push(render(s, 'ddata'));
    expect(seen[0]).toBe(1);
    expect(seen[254]).toBe(255);
    expect(seen[255]).toBe(0);
    expect(Math.max(...seen)).toBe(255);
  });

  it('shares one counter across birth, data and device death routes, and NBIRTH resets it', async () => {
    const { api } = fakeApi('edge');
    const s = await sequence.create({}, api);
    expect(render(s, 'nbirth')).toBe(0);
    expect(render(s, 'dbirth')).toBe(1);
    expect(render(s, 'ddata')).toBe(2);
    expect(render(s, 'ddeath')).toBe(3);
    expect(render(s, 'nbirth')).toBe(0);
    expect(render(s, 'ddata')).toBe(1);
  });

  it('does not number NDEATH', async () => {
    const { api } = fakeApi('edge');
    const s = await sequence.create({}, api);
    expect(s.beforeRender({ name: 'ndeath' }, {})).toBeUndefined();
  });

  it('dry-run renders peek without advancing', async () => {
    const { api } = fakeApi('edge');
    const s = await sequence.create({}, api);
    render(s, 'nbirth');
    expect(render(s, 'ddata', { dryRun: true })).toBe(1);
    expect(render(s, 'ddata', { dryRun: true })).toBe(1);
    expect(render(s, 'nbirth', { dryRun: true })).toBe(0);
    expect(render(s, 'ddata')).toBe(1);
  });

  it('allocates lazily: a render skipped by an earlier behavior consumes nothing', async () => {
    const { api } = fakeApi('edge');
    const s = await sequence.create({}, api);
    render(s, 'nbirth');
    s.beforeRender({ name: 'ddata' }, {}); // vars returned but never merged
    expect(render(s, 'ddata')).toBe(1);
  });

  it('honors routes, resetOn, modulus and var options', async () => {
    const { api } = fakeApi('edge');
    const s = await sequence.create({ routes: ['a', 'b'], resetOn: ['a'], modulus: 3, var: 'n' }, api);
    const merged = (name) => { const r = s.beforeRender({ name }, {}); const o = {}; if (r) Object.assign(o, r.vars); return o.n; };
    expect(merged('a')).toBe(0);
    expect(merged('b')).toBe(1);
    expect(merged('b')).toBe(2);
    expect(merged('b')).toBe(0);
    expect(merged('c')).toBeUndefined();
  });
});

describe('sequence: host', () => {
  it('accepts in-order messages including the 255 → 0 wrap', async () => {
    const { api, events } = fakeApi('host');
    const s = await sequence.create({}, api);
    s.beforeInbound({}, inbound('NBIRTH', 250));
    for (let q = 251; q < 256; q++) s.beforeInbound({}, inbound('DDATA', q, { device: 'D' }));
    s.beforeInbound({}, inbound('DDATA', 0, { device: 'D' }));
    s.beforeInbound({}, inbound('DBIRTH', 1, { device: 'E' }));
    expect(events).toEqual([]);
    expect(s.state('G/N').expected).toBe(2);
  });

  it('emits seq_gap for a forward jump and seq_ok when late messages fill it', async () => {
    const { api, events } = fakeApi('host');
    const s = await sequence.create({}, api);
    s.beforeInbound({}, inbound('NBIRTH', 0));
    s.beforeInbound({}, inbound('DDATA', 1, { device: 'D' }));
    s.beforeInbound({}, inbound('DDATA', 4, { device: 'D' }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'sparkplug.seq_gap', data: { group: 'G', node: 'N', expected: 2, got: 4, missing: [2, 3] } });
    expect(s.state('G/N').pending).toEqual([2, 3]);
    s.beforeInbound({}, inbound('DDATA', 3, { device: 'D' }));
    expect(events).toHaveLength(1);
    s.beforeInbound({}, inbound('DDATA', 2, { device: 'D' }));
    expect(events[1]).toMatchObject({ name: 'sparkplug.seq_ok', data: { node: 'N' } });
    s.beforeInbound({}, inbound('DDATA', 5, { device: 'D' }));
    expect(events).toHaveLength(2);
  });

  it('counts a duplicate as late, not as a gap', async () => {
    const { api, events } = fakeApi('host');
    const s = await sequence.create({}, api);
    s.beforeInbound({}, inbound('NBIRTH', 0));
    s.beforeInbound({}, inbound('NDATA', 1));
    s.beforeInbound({}, inbound('NDATA', 1));
    expect(events).toEqual([]);
    expect(s.status().counters.late).toBe(1);
  });

  it('validates per node, so seq is shared across devices', async () => {
    const { api, events } = fakeApi('host');
    const s = await sequence.create({}, api);
    s.beforeInbound({}, inbound('NBIRTH', 0));
    s.beforeInbound({}, inbound('DDATA', 1, { device: 'A' }));
    s.beforeInbound({}, inbound('DDATA', 2, { device: 'B' }));
    s.beforeInbound({}, inbound('DDATA', 2, { device: 'A' }));
    expect(events.filter((e) => e.name === 'sparkplug.seq_gap')).toEqual([]);
    expect(s.status().counters.late).toBe(1);
  });

  it('scope device keeps separate counters per device (NF legacy)', async () => {
    const { api, events } = fakeApi('host');
    const s = await sequence.create({ scope: 'device' }, api);
    s.beforeInbound({}, inbound('DBIRTH', 10, { device: 'A' }));
    s.beforeInbound({}, inbound('DBIRTH', 50, { device: 'B' }));
    s.beforeInbound({}, inbound('DDATA', 11, { device: 'A' }));
    s.beforeInbound({}, inbound('DDATA', 51, { device: 'B' }));
    expect(events).toEqual([]);
  });

  it('processes a message once even when several routes match it', async () => {
    const { api, events } = fakeApi('host');
    const s = await sequence.create({}, api);
    s.beforeInbound({}, inbound('NBIRTH', 0));
    const ctx = inbound('NDATA', 1);
    s.beforeInbound({ name: 'a' }, ctx);
    s.beforeInbound({ name: 'b' }, ctx);
    expect(events).toEqual([]);
    expect(s.state('G/N').expected).toBe(2);
  });

  it('NDEATH clears the node; a missing seq is a violation', async () => {
    const { api } = fakeApi('host');
    const s = await sequence.create({}, api);
    s.beforeInbound({}, inbound('NBIRTH', 0));
    s.beforeInbound({}, inbound('NDEATH', null, { msg: { metrics: [] } }));
    expect(s.state('G/N')).toBeNull();
    s.beforeInbound({}, inbound('NDATA', null, { msg: { seq: null, metrics: [] } }));
    expect(s.status().counters.missing).toBe(1);
  });

  it('ignores NCMD/DCMD and non-Sparkplug messages', async () => {
    const { api, events } = fakeApi('host');
    const s = await sequence.create({}, api);
    s.beforeInbound({}, inbound('NCMD', 99));
    s.beforeInbound({}, { t: { foo: 'x' }, msg: { seq: 1, metrics: [] } });
    s.beforeInbound({}, { t: { type: 'DDATA', node: 'N' }, msg: 'text' });
    expect(events).toEqual([]);
    expect(s.status().counters.messages).toBe(0);
  });

  it('can be seeded from the store (fixtures)', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock, initial: { sequence: { 'G/N': { expected: 7 } } } });
    const { api, events } = fakeApi('host', { store });
    const s = await sequence.create({}, api);
    await s.start();
    s.beforeInbound({}, inbound('DDATA', 9, { device: 'D' }));
    expect(events[0]).toMatchObject({ name: 'sparkplug.seq_gap', data: { missing: [7, 8] } });
  });
});

describe('sequence: helpers', () => {
  const { helpers } = sequence;
  it('resolveOptions renders templates from params; durations become ms strings', async () => {
    const api = { params: { a: 3, d: 2000 }, integration: { id: 'x' } };
    const r = await helpers.resolveOptions({ n: '{{ params.a }}', t: '{{ params.d }}', nested: { s: '{{ integration.id }}' }, keep: 5 }, api, ['t']);
    expect(r).toEqual({ n: 3, t: '2000ms', nested: { s: 'x' }, keep: 5 });
  });
  it('toMs: numbers are seconds, strings are durations', () => {
    expect(helpers.toMs(2, 0)).toBe(2000);
    expect(helpers.toMs('500ms', 0)).toBe(500);
    expect(helpers.toMs('1m', 0)).toBe(60000);
    expect(helpers.toMs(undefined, 7)).toBe(7);
    expect(helpers.toMs('bogus', 7)).toBe(7);
  });
  it('topicInfo builds node and device keys', () => {
    expect(helpers.topicInfo({ t: { group: 'G', type: 'ddata', node: 'N', device: 'D' } })).toMatchObject({ type: 'DDATA', nodeKey: 'G/N', deviceKey: 'G/N/D' });
    expect(helpers.topicInfo({ t: { group: 'G', type: 'NDATA', node: 'N', device: '' } }).deviceKey).toBe('G/N');
    expect(helpers.topicInfo({ t: {} })).toBeNull();
  });
});
