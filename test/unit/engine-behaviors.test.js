// The engine with the real engine-owned behaviors (scheduler, pinned_names, writeback,
// outbound_writes, store_and_forward) and the real lib/nf fake.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { makeIntegration, def, flush, NOW, NS, createManualClock, nfFake } = require('./engine-helpers');

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function site(clock, pts) {
  const nf = nfFake.create({ clock });
  for (const p of pts) nf.addPoint(Object.assign({ layer: 'model' }, p));
  return nf;
}

const values = (over = {}) => Object.assign({
  name: 'values', trigger: ['interval', 'cov'], topic: 'out/{{ group.device }}',
  payload: { trig: '{{ trigger }}', points: [{ $each: '{{ points }}', $as: 'p', n: '{{ p.externalName }}', v: '{{ p.value }}' }] },
}, over);

describe('engine with real behaviors', () => {
  it('scheduler drives interval and cov publishes from exporter groups', async () => {
    const clock = createManualClock(NOW);
    const nf = site(clock, [{ uuid: U(1), name: 'a', attrs: { device_id: 'D' }, value: 1 }, { uuid: U(2), name: 'b', attrs: { device_id: 'D' }, value: 2 }]);
    const d = def({ edge: { behaviors: { scheduler: { defaults: { full_every: '10s', min_interval: '0s' } } }, export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' }, outbound: [values()] } });
    const { conn, integ } = await makeIntegration(d, { role: 'edge', select: { layer: 'model', query: {} } }, { clock, nf });
    clock.advance(10000);
    await flush(10);
    const first = conn.published.map((p) => JSON.parse(p.payload.toString()));
    expect(first.length).toBeGreaterThanOrEqual(1);
    expect(first[0]).toMatchObject({ trig: 'interval', points: [{ n: 'a', v: 1 }, { n: 'b', v: 2 }] });
    conn.published.length = 0;
    nf.emitUpdate(U(2), 5);
    await flush(10);
    clock.advance(1);
    await flush(10);
    const cov = conn.published.map((p) => JSON.parse(p.payload.toString()));
    expect(cov).toEqual([{ trig: 'cov', points: [{ n: 'b', v: 5 }] }]);
    expect(integ.status().behaviors.scheduler.counters.cov).toBe(1);
  });

  it('pinned_names keeps external names across NF renames', async () => {
    const clock = createManualClock(NOW);
    const nf = site(clock, [{ uuid: U(1), name: 'Supply Temp', attrs: { device_id: 'D' }, value: 1 }]);
    const d = def({ edge: { behaviors: { pinned_names: {} }, export: { device: '{{ p.attrs.device_id }}', name: '{{ $lowercase($replace(p.name, " ", "_")) }}', pin: true }, outbound: [values({ trigger: ['interval'] })] } });
    const { integ } = await makeIntegration(d, { role: 'edge', select: { layer: 'model', query: {} } }, { clock, nf });
    let out = await integ.api.publish('values', {});
    expect(out[0].payload.points[0].n).toBe('supply_temp');
    integ.exporter.views.get(U(1)).name = 'Discharge Temp';
    await integ.exporter.recompute();
    out = await integ.api.publish('values', {});
    expect(out[0].payload.points[0].n).toBe('supply_temp');
  });

  it('writeback applies inbound writes through the command service and relinquishes onAbsent', async () => {
    const clock = createManualClock(NOW);
    const nf = site(clock, [
      { uuid: U(1), name: 'sp1', attrs: { device_id: 'D' }, value: 20, writable: true },
      { uuid: U(2), name: 'sp2', attrs: { device_id: 'D' }, value: 30, writable: true },
    ]);
    const d = def({
      edge: {
        behaviors: { writeback: {} },
        export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' },
        outbound: [],
        inbound: [{
          name: 'config', topic: 'cfg/{device}', kind: ['config', 'write'], fullDocument: true,
          foreach: { path: '{{ msg.points }}', as: ['k', 'pc'] },
          write: { target: '{{ k }}', device: '{{ t.device }}', value: '{{ pc.set_value }}' },
        }],
      },
    }, { writePolicy: { relinquish: ['onNull', 'onAbsent'], priority: 9 } });
    const { conn, integ } = await makeIntegration(d, { role: 'edge', select: { layer: 'model', query: {} } }, { clock, nf });
    const states = [];
    integ.api.on('writeback.state', (s) => states.push([s.point, s.value_state]));
    conn.deliver('cfg/D', { points: { sp1: { set_value: 22 }, sp2: { set_value: 33 } } });
    await flush(20);
    expect(nf.effective(U(1))).toMatchObject({ value: 22 });
    expect(nf.effective(U(2))).toMatchObject({ value: 33 });
    conn.deliver('cfg/D', { points: { sp1: { set_value: 22 } } });
    await flush(20);
    expect(nf.getPoint(U(2)).value).toBe(30);
    expect(states.some(([p, s]) => p === 'sp1' && s === 'applied')).toBe(true);
    expect(integ.status().behaviors.writeback).toBeTruthy();
  });

  it('writeback refuses writes on a readOnly integration (api.integration.readOnly)', async () => {
    const clock = createManualClock(NOW);
    const nf = site(clock, [{ uuid: U(1), name: 'sp', attrs: { device_id: 'D' }, writable: true }]);
    const d = def({ edge: { behaviors: { writeback: {} }, export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' }, inbound: [] } });
    const { integ } = await makeIntegration(d, { role: 'edge', select: { layer: 'model' }, readOnly: true }, { clock, nf });
    const errs = await integ.handleInboundWrites([{ uuid: U(1), point: integ.exporter.views.get(U(1)), target: 'sp', device: 'D', value: 1 }], {});
    expect(errs.length).toBe(1);
    expect(nf.calls.write || []).toHaveLength(0);
  });

  it('outbound_writes publishes host writes via api.publish("writes") and confirms by echo', async () => {
    const d = def({
      host: {
        behaviors: { outbound_writes: {} },
        identity: { layer: 'hpl:t', uuid: { namespace: NS, algorithm: 'md5' } },
        inbound: [{ name: 'data', topic: 'dev/{device}/data', kind: 'data', foreach: { path: '{{ msg.points }}', as: 'pt' }, point: { key: "{{ t.device & '/' & pt.name }}", name: '{{ pt.name }}', parent: '{{ t.device }}', value: '{{ pt.v }}' } }],
        writes: {
          group: '{{ p.attrs.device }}',
          topic: 'dev/{{ group.key }}/cmd',
          payload: { set: [{ $each: '{{ writes }}', $as: 'w', name: '{{ w.point.name }}', value: '{{ w.value }}' }] },
          confirm: { mode: 'echo', timeout: '5s' },
        },
      },
    });
    const clock = createManualClock(NOW);
    const { integ, conn } = await makeIntegration(d, { role: 'host' }, { clock });
    conn.deliver('dev/V1/data', { points: [{ name: 'sp', v: 20 }] });
    await flush();
    const uuid = [...integ.router.pointsByUuid.keys()][0];
    const pending = integ.handleDriverWrites([{ uuid, value: 21, point: { uuid, splitAttrs: [{ layer: 'mqtt', attrs: { integration: 'it', device: 'V1' } }] } }]);
    await flush();
    expect(conn.published.map((p) => [p.topic, JSON.parse(p.payload.toString())])).toEqual([['dev/V1/cmd', { set: [{ name: 'sp', value: 21 }] }]]);
    conn.deliver('dev/V1/data', { points: [{ name: 'sp', v: 21 }] });
    expect(await pending).toEqual([]);
    // no echo → timeout error
    const p2 = integ.handleDriverWrites([{ uuid, value: 25, point: { uuid } }]);
    await flush();
    clock.advance(6000);
    const errs = await p2;
    expect(errs[0].uuid).toBe(uuid);
  });

  it('store_and_forward (messages mode) captures messages whose publish failed', async () => {
    const os = require('os');
    const fs = require('fs');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-sf-'));
    const clock = createManualClock(NOW);
    const nf = site(clock, [{ uuid: U(1), name: 'a', attrs: { device_id: 'D' }, value: 1 }]);
    const d = def({ edge: { behaviors: { store_and_forward: { mode: 'messages', dir } }, export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' }, outbound: [values({ trigger: ['interval'] })] } });
    const { integ, conn } = await makeIntegration(d, { role: 'edge', select: { layer: 'model', query: {} } }, { clock, nf });
    conn.failPublish = new Error('offline');
    const out = await integ.api.publish('values', {});
    expect(out).toEqual([]);
    expect(integ.exporter.counters.captured).toBe(1);
    expect(integ.status().behaviors.store_and_forward).toBeTruthy();
  });
});

describe('host writes from the command-actions stream (writeSource: actions)', () => {
  it('turns WRITE actions on our points into outbound writes', async () => {
    const d = def({
      host: {
        identity: { layer: 'hpl:t', uuid: { namespace: NS, algorithm: 'md5' } },
        inbound: [{ name: 'data', topic: 'dev/{device}/data', kind: 'data', foreach: { path: '{{ msg.points }}', as: 'pt' }, point: { key: "{{ t.device & '/' & pt.name }}", name: '{{ pt.name }}', parent: '{{ t.device }}', value: '{{ pt.v }}' } }],
        writes: { topic: 'dev/{{ writes[0].point.attrs.device }}/cmd', payload: { value: '{{ writes[0].value }}' } },
      },
    });
    const clock = createManualClock(NOW);
    const { integ, conn, nf } = await makeIntegration(d, { role: 'host', writeSource: 'actions' }, { clock });
    conn.deliver('dev/V1/data', { points: [{ name: 'sp', v: 20 }] });
    await flush();
    const uuid = [...integ.router.pointsByUuid.keys()][0];
    nf.externalWrite(uuid, 25);
    await flush(10);
    expect(conn.published.map((p) => [p.topic, JSON.parse(p.payload.toString())])).toEqual([['dev/V1/cmd', { value: 25 }]]);
    expect(integ.follower.status().counters.writes).toBe(1);
  });
});
