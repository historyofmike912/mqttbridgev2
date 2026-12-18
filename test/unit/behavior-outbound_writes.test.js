import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ow = require('../../lib/behaviors/outbound_writes');
const { createManualClock } = require('../../lib/clock');

const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function setup(writes, options = {}) {
  const clock = createManualClock(1000);
  const published = [];
  const emitted = [];
  const listeners = new Map();
  const api = {
    clock, params: {}, integration: { id: 'h', role: 'host' }, log: { debug() {}, info() {}, warn() {}, error() {} },
    protocol: { roles: { host: { writes } } },
    publish: async (route, o) => { published.push({ route, ...o }); },
    emit(name, d) { emitted.push({ name, data: d }); for (const f of listeners.get(name) || []) f(d); },
    on(name, f) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(f); return () => {}; },
  };
  const b = ow.create(options, api);
  return { b, api, clock, published, emitted };
}
const pt = (uuid, node, device) => ({ uuid, device, attrs: { edge_node_id: node, device_id: device, metric_name: uuid } });
const wr = (uuid, node, device, value, extra = {}) => ({ point: pt(uuid, node, device), value, priority: 10, relinquish: false, command: { id: '1' }, ...extra });

describe('outbound_writes', () => {
  it('groups writes and publishes the writes route once per group', async () => {
    const { b, published } = setup({ group: "{{ w.point.attrs.edge_node_id & '/' & w.point.attrs.device_id }}" });
    await b.start();
    const r = await b.onWrites([wr('a', 'N1', 'D1', 1), wr('b', 'N1', 'D1', 2), wr('c', 'N2', 'D9', 3)], {});
    expect(published.map((p) => [p.route, p.group.key, p.writes.length, p.trigger])).toEqual([['writes', 'N1/D1', 2, 'write'], ['writes', 'N2/D9', 1, 'write']]);
    expect(r).toMatchObject({ handled: true, results: [{ uuid: 'a', ok: true }, { uuid: 'b', ok: true }, { uuid: 'c', ok: true }] });
  });

  it('document mode renders the patch and emits document.patch', async () => {
    const { b, emitted } = setup({
      group: '{{ w.point.device }}', document: 'config',
      patch: { pointset: { points: { $eachMap: '{{ writes }}', $as: 'w', $key: '{{ w.point.uuid }}', $value: { set_value: "{{ w.relinquish ? '$delete' : w.value }}" } } } },
    });
    await b.start();
    await b.onWrites([wr('a', 'N', 'AHU-1', 21), wr('b', 'N', 'AHU-1', null, { relinquish: true })], {});
    const e = emitted.find((x) => x.name === 'document.patch');
    expect(e.data).toMatchObject({ document: 'config', key: 'AHU-1', device: 'AHU-1' });
    expect(e.data.patch.pointset.points.a).toEqual({ set_value: 21 });
    expect(e.data.writes).toHaveLength(2);
  });

  it('echo confirmation succeeds when the inbound value matches, fails on timeout', async () => {
    const { b, clock, api } = setup({ confirm: { mode: 'echo', timeout: '5s' } });
    await b.start();
    const p = b.onWrites([wr('a', 'N', 'D', 21), wr('b', 'N', 'D', 1)], {});
    await settle();
    b.afterInbound({ name: 'data', kind: 'data' }, {}, { points: [{ uuid: 'a', value: 20 }] });
    b.afterInbound({ name: 'data', kind: 'data' }, {}, { points: [{ uuid: 'a', value: 21 }] });
    api.emit('points:update', { uuid: 'zzz', value: 1 });
    clock.advance(5000);
    const r = await p;
    expect(r.results).toMatchObject([{ uuid: 'a', ok: true }, { uuid: 'b', ok: false, error: expect.stringMatching(/no echo/) }]);
    expect(r.errors).toHaveLength(1);
  });

  it('ack_field confirmation from write.ack events and kind: ack routes', async () => {
    const { b, api } = setup({ confirm: 'ack_field:10s' });
    await b.start();
    const p = b.onWrites([wr('a', 'N', 'D', 21), wr('b', 'N', 'D', 1), wr('c', 'N', 'D', 1)], {});
    await settle();
    api.emit('write.ack', { uuid: 'a', value_state: 'updating' }); // keeps waiting
    api.emit('write.ack', [{ uuid: 'a', value_state: 'applied' }, { point: { uuid: 'b' }, value_state: 'failure', message: 'out of range' }]);
    b.afterInbound({ name: 'state', kind: ['ack'] }, {}, { points: [{ uuid: 'c', value: 'applied' }] });
    const r = await p;
    expect(r.results).toMatchObject([{ uuid: 'a', ok: true }, { uuid: 'b', ok: false, error: 'out of range' }, { uuid: 'c', ok: true }]);
  });

  it('relinquish writes are not confirmed by default', async () => {
    const { b } = setup({ confirm: 'echo:5s' });
    await b.start();
    const r = await b.onWrites([wr('a', 'N', 'D', null, { relinquish: true })], {});
    expect(r.results[0].ok).toBe(true);
  });

  it('a publish failure fails the group', async () => {
    const { b, api } = setup({ confirm: 'echo:5s' });
    api.publish = async () => { throw new Error('not connected'); };
    await b.start();
    const r = await b.onWrites([wr('a', 'N', 'D', 1)], {});
    expect(r.results[0]).toMatchObject({ ok: false, error: 'not connected' });
    expect(b.status().counters.failed).toBe(1);
  });
});
