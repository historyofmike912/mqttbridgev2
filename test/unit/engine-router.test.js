import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { makeIntegration, def, behavior, flush, NS, NOW } = require('./engine-helpers');
const { nameUuid } = require('../../lib/engine/uuid');

const hostDef = (inbound, extra = {}) => def({
  host: Object.assign({
    identity: { layer: 'hpl:test:{{ integration.id }}', uuid: { namespace: NS, algorithm: 'md5' } },
    inbound,
  }, extra),
});

const dataRoute = (over = {}) => Object.assign({
  name: 'data',
  topic: 'dev/{device}/data',
  kind: 'data',
  foreach: { path: '{{ msg.points }}', as: 'pt' },
  point: {
    key: "{{ t.device & '/' & pt.name }}",
    name: '{{ pt.name }}',
    parent: '{{ t.device }}',
    attrs: { units_raw: '{{ pt.u }}', '*': '{{ pt.extra }}' },
    value: '{{ pt.v }}',
    timestamp: '{{ msg.ts }}',
  },
}, over);

describe('engine router', () => {
  it('maps data messages to points, upserts metadata once and writes values', async () => {
    const { integ, nf, conn } = await makeIntegration(hostDef([dataRoute()]), { role: 'host' });
    expect(conn.subscribed).toEqual([{ filter: 'dev/+/data', qos: 0 }]);
    conn.deliver('dev/AHU-1/data', { ts: NOW, points: [{ name: 'sat', v: 13.2, u: 'C', extra: { a: 1, b: 'x' } }, { name: 'rat', v: 20 }] });
    await flush();
    const uuid = nameUuid(NS, 'AHU-1/sat', 'md5');
    const up = nf.calls.upsert.flat();
    expect(up).toHaveLength(2);
    const sat = up.find((p) => p.uuid === uuid);
    expect(sat).toMatchObject({ layer: 'mqtt', name: 'sat', parentName: 'AHU-1', hplDriver: 'mqtt' });
    expect(sat.attrs).toMatchObject({ units_raw: 'C', a: '1', b: 'x', integration: 'it', device: 'AHU-1', point: 'AHU-1/sat', protocolLayer: 'hpl:test:it', topic: 'dev/AHU-1/data' });
    expect(nf.history(uuid)).toEqual([{ ts: NOW, value: 13.2 }]);

    // same metadata again: no upsert, only data
    conn.deliver('dev/AHU-1/data', { ts: NOW + 1000, points: [{ name: 'sat', v: 13.5, u: 'C', extra: { a: 1, b: 'x' } }] });
    await flush();
    expect(nf.calls.upsert).toHaveLength(1);
    expect(nf.history(uuid).map((h) => h.value)).toEqual([13.2, 13.5]);
    expect(integ.router.lastValue.get(uuid)).toEqual({ value: 13.5, ts: NOW + 1000 });
  });

  it('uses sha1 (v5) identity and identity.uuid.key', async () => {
    const d = hostDef([dataRoute()]);
    d.roles.host.identity.uuid = { namespace: NS, algorithm: 'sha1', key: "{{ 'x:' & key }}" };
    const { integ } = await makeIntegration(d, { role: 'host' });
    const r = await integ.router.handle('dev/D/data', Buffer.from(JSON.stringify({ points: [{ name: 'p', v: 1 }] })), {}, { dryRun: true });
    expect(r.points[0].uuid).toBe(nameUuid(NS, 'x:D/p', 'sha1'));
    expect(r.points[0].uuid[14]).toBe('5');
  });

  it('supports foreach over an object with as: [k, v] and where', async () => {
    const route = dataRoute({
      foreach: { path: '{{ msg.points }}', as: ['k', 'v'], where: "{{ k != 'skip' }}" },
      point: { key: "{{ t.device & '/' & k }}", name: '{{ k }}', value: '{{ v.present_value }}' },
    });
    const { integ } = await makeIntegration(hostDef([route]), { role: 'host' });
    const r = await integ.router.handle('dev/D/data', Buffer.from(JSON.stringify({ points: { a: { present_value: 1 }, skip: { present_value: 2 }, b: { present_value: 3 } } })), {}, { dryRun: true });
    expect(r.points.map((p) => [p.key, p.value])).toEqual([['D/a', 1], ['D/b', 3]]);
  });

  it('supports foreach over an object with a single name (bound to {key, value})', async () => {
    const route = dataRoute({ foreach: { path: '{{ msg.points }}', as: 'e' }, point: { key: '{{ e.key }}', value: '{{ e.value }}' } });
    const { integ } = await makeIntegration(hostDef([route]), { role: 'host' });
    const r = await integ.router.handle('dev/D/data', Buffer.from('{"points":{"x":1,"y":2}}'), {}, { dryRun: true });
    expect(r.points.map((p) => [p.key, p.value])).toEqual([['x', 1], ['y', 2]]);
  });

  it('metadata kind updates attributes without writing data', async () => {
    const route = dataRoute({ name: 'meta', kind: 'metadata', point: { key: "{{ t.device & '/' & pt.name }}", name: '{{ pt.name }}', units: '{{ pt.u }}' } });
    const { nf, conn } = await makeIntegration(hostDef([route]), { role: 'host' });
    conn.deliver('dev/D/data', { points: [{ name: 'p', v: 5, u: 'DEGREES_CELSIUS' }] });
    await flush();
    expect(nf.calls.upsert.flat()[0].units).toBe('DEGREES_CELSIUS');
    expect(nf.calls.writeData || []).toHaveLength(0);
  });

  it('membership: replace marks points absent from a full message stale', async () => {
    const route = dataRoute();
    route.point.membership = 'replace';
    const { nf, conn } = await makeIntegration(hostDef([route]), { role: 'host' });
    conn.deliver('dev/D/data', { points: [{ name: 'a', v: 1 }, { name: 'b', v: 2 }] });
    await flush();
    conn.deliver('dev/D/data', { points: [{ name: 'a', v: 1 }] });
    await flush();
    const stale = nf.calls.markStale.map((c) => c.uuids).flat();
    expect(stale).toEqual([nameUuid(NS, 'D/b', 'md5')]);
  });

  it('kind death marks the points of the matched entity stale', async () => {
    const death = { name: 'death', topic: 'dev/{device}/death', kind: 'death' };
    const { nf, conn } = await makeIntegration(hostDef([dataRoute(), death]), { role: 'host' });
    conn.deliver('dev/A/data', { points: [{ name: 'p', v: 1 }] });
    conn.deliver('dev/B/data', { points: [{ name: 'p', v: 1 }] });
    await flush();
    conn.deliver('dev/A/death', {});
    await flush();
    expect(nf.calls.markStale.map((c) => c.uuids).flat()).toEqual([nameUuid(NS, 'A/p', 'md5')]);
  });

  it('kind event/command emits on the bus; capture stores per-device values', async () => {
    const ev = { name: 'cmd', topic: 'dev/{device}/cmd', kind: 'command', event: { name: 'rebirth', data: '{{ {"device": t.device} }}' }, capture: { etag: '{{ msg.etag }}' } };
    const { integ, conn } = await makeIntegration(hostDef([ev]), { role: 'host' });
    const seen = [];
    integ.api.on('rebirth', (d) => seen.push(d));
    conn.deliver('dev/N1/cmd', { etag: 'e1' });
    await flush();
    expect(seen).toEqual([{ device: 'N1' }]);
    expect(integ.store.getSync('captured')).toEqual({ N1: { etag: 'e1' } });
  });

  it('runs all matching routes in order unless final', async () => {
    const a = dataRoute({ name: 'a' });
    const b = Object.assign(dataRoute({ name: 'b' }), { point: { key: "{{ 'b/' & pt.name }}", value: '{{ pt.v }}' } });
    const { integ } = await makeIntegration(hostDef([a, b]), { role: 'host' });
    let r = await integ.router.handle('dev/D/data', Buffer.from('{"points":[{"name":"x","v":1}]}'), {}, { dryRun: true });
    expect(r.matched).toEqual(['a', 'b']);
    const { integ: i2 } = await makeIntegration(hostDef([Object.assign(dataRoute({ name: 'a' }), { final: true }), b]), { role: 'host' });
    r = await i2.router.handle('dev/D/data', Buffer.from('{"points":[{"name":"x","v":1}]}'), {}, { dryRun: true });
    expect(r.matched).toEqual(['a']);
  });

  it('isolates errors per route and counts decode errors', async () => {
    const bad = dataRoute({ name: 'bad', point: { key: '{{ $nosuchfn(pt.name) }}', value: '{{ pt.v }}' } });
    const good = dataRoute({ name: 'good' });
    const { integ, nf, conn } = await makeIntegration(hostDef([bad, good]), { role: 'host' });
    conn.deliver('dev/D/data', { points: [{ name: 'x', v: 1 }] });
    await flush();
    expect(nf.calls.upsert.flat()).toHaveLength(1);
    const st = integ.router.status();
    expect(st.routes.bad.errors).toBeGreaterThan(0);
    expect(st.routes.good.matched).toBe(1);
    conn.deliver('dev/D/data', Buffer.from('{not json'));
    await flush();
    expect(integ.router.counters.decodeErrors).toBe(1);
    const recent = integ.recentMessages();
    expect(recent.some((m) => m.status === 'error')).toBe(true);
  });

  it('when filters and beforeInbound can drop or add vars', async () => {
    const route = dataRoute({ when: "{{ t.device != 'ignored' }}" });
    route.point.name = '{{ prefix & pt.name }}';
    const b = behavior(() => ({ beforeInbound: (r, ctx) => (ctx.t.device === 'drop' ? { drop: true } : { vars: { prefix: 'X-' } }) }));
    const { integ } = await makeIntegration(hostDef([route], { behaviors: { tb: {} } }), { role: 'host' }, { behaviors: { tb: b } });
    let r = await integ.router.handle('dev/ignored/data', Buffer.from('{"points":[{"name":"p","v":1}]}'), {}, { dryRun: true });
    expect(r.matched).toEqual([]);
    r = await integ.router.handle('dev/drop/data', Buffer.from('{"points":[{"name":"p","v":1}]}'), {}, { dryRun: true });
    expect(r.points).toEqual([]);
    r = await integ.router.handle('dev/ok/data', Buffer.from('{"points":[{"name":"p","v":1}]}'), {}, { dryRun: true });
    expect(r.points[0].name).toBe('X-p');
  });

  it('readOnly keeps host ingest subscriptions but drops write/command routes', async () => {
    const cmd = { name: 'cmd', topic: 'cmd/{device}', kind: 'command', event: { name: 'x' } };
    const { conn } = await makeIntegration(hostDef([dataRoute(), cmd]), { role: 'host', readOnly: true });
    expect(conn.subscribed.map((s) => s.filter)).toEqual(['dev/+/data']);
    const d = def({ edge: { export: { device: '{{ p.name }}', name: '{{ p.name }}' }, subscribe: [{ topic: 'w/#' }], inbound: [
      { name: 'w', topic: 'w/{device}/{name}', kind: 'write', write: { target: '{{ t.name }}', device: '{{ t.device }}', value: '{{ msg }}' } },
      { name: 'ev', topic: 'state/{h}', kind: 'event', event: { name: 'st' } },
    ] } });
    const { conn: c2, integ } = await makeIntegration(d, { role: 'edge', readOnly: true });
    expect(c2.subscribed.map((s) => s.filter)).toEqual(['state/+']);
    const r = await integ.router.handle('w/D/x', Buffer.from('1'), {}, { dryRun: true });
    expect(r.matched).toEqual([]);
  });

  it('dedupes subscriptions and honors explicit subscribe lists', async () => {
    const r1 = dataRoute({ name: 'r1', topic: 'dev/{device}/data' });
    const r2 = dataRoute({ name: 'r2', topic: 'dev/{rest...}' });
    const { conn } = await makeIntegration(hostDef([r1, r2]), { role: 'host' });
    expect(conn.subscribed.map((s) => s.filter)).toEqual(['dev/#']);
    const { conn: c2 } = await makeIntegration(hostDef([r1], { subscribe: [{ topic: '{{ params.root }}/#', qos: 1 }] }), { role: 'host', params: { root: 'site' } });
    expect(c2.subscribed).toEqual([{ filter: 'site/#', qos: 1 }]);
  });

  it('edge inbound writes resolve external names and apply the default write policy', async () => {
    const d = def({
      edge: {
        export: { device: "{{ p.attrs.device_id }}", name: '{{ p.name }}' },
        outbound: [],
        inbound: [{
          name: 'config', topic: 'cfg/{device}', kind: 'write',
          foreach: { path: '{{ msg.points }}', as: ['k', 'pc'] },
          write: { target: '{{ k }}', device: '{{ t.device }}', value: '{{ pc.value }}', relinquish: '{{ pc.value = null }}' },
        }],
      },
    });
    const { createManualClock, nfFake } = require('./engine-helpers');
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    nf.addPoint({ uuid: '11111111-1111-4111-8111-111111111111', name: 'sp', layer: 'model', attrs: { device_id: 'AHU-1' }, value: 20, writable: true });
    const { integ, conn } = await makeIntegration(d, { role: 'edge', select: { layer: 'model', query: {} }, writePolicy: { priority: 9 } }, { nf, clock });
    conn.deliver('cfg/AHU-1', { points: { sp: { value: 22 }, nope: { value: 1 } } });
    await flush(10);
    expect(nf.calls.start[0][0] || nf.calls.start[0]).toMatchObject({ name: 'mqtt:it:AHU-1' });
    const w = nf.calls.write[0][0] || nf.calls.write[0];
    expect(w.writes).toEqual([{ uuid: '11111111-1111-4111-8111-111111111111', layer: '', value: 22, priority: 9 }]);
    expect(integ.router.status().routes.config.lastError).toMatch(/unknown write target AHU-1\/nope/);
    // relinquish
    conn.deliver('cfg/AHU-1', { points: { sp: { value: null } } });
    await flush(10);
    expect(nf.calls.clear).toHaveLength(1);
  });

  it('edge writes go to a behavior first (writeback) when it handles them', async () => {
    const d = def({
      edge: {
        behaviors: { wb: {} },
        export: { device: "{{ p.attrs.device_id }}", name: '{{ p.name }}' },
        inbound: [{ name: 'w', topic: 'w/{device}/{name}', kind: 'write', write: { target: '{{ t.name }}', device: '{{ t.device }}', value: '{{ msg }}' } }],
      },
    });
    const got = [];
    const wb = behavior(() => ({ onWrites: (writes) => { got.push(...writes); return { handled: true, errors: [] }; } }));
    const { createManualClock, nfFake } = require('./engine-helpers');
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    nf.addPoint({ uuid: '22222222-2222-4222-8222-222222222222', name: 'mode', layer: 'model', attrs: { device_id: 'D' } });
    const { conn } = await makeIntegration(d, { role: 'edge', select: { layer: 'model' } }, { nf, clock, behaviors: { wb } });
    conn.deliver('w/D/mode', '3');
    await flush(10);
    expect(got.map((w) => [w.uuid, w.value, w.device, w.target])).toEqual([['22222222-2222-4222-8222-222222222222', 3, 'D', 'mode']]);
    expect(nf.calls.write || []).toHaveLength(0);
  });

  it('readOnly refuses inbound writes', async () => {
    const d = def({ edge: { export: { device: '{{ p.name }}', name: '{{ p.name }}' }, inbound: [] } });
    const { integ } = await makeIntegration(d, { role: 'edge', readOnly: true });
    const errs = await integ.handleInboundWrites([{ uuid: 'u', point: { uuid: 'u' }, value: 1 }], {});
    expect(errs).toEqual([{ uuid: 'u', message: 'integration is read-only' }]);
  });
});
