import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { makeIntegration, def, behavior, flush, NOW, createManualClock, nfFake } = require('./engine-helpers');

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function siteNf(clock, points) {
  const nf = nfFake.create({ clock });
  for (const p of points) nf.addPoint(Object.assign({ layer: 'model' }, p));
  return nf;
}

const basePoints = [
  { uuid: U(1), name: 'SAT', attrs: { device_id: 'AHU-1', class: 'supplyAirTemp', equipRef: 'AHU-1003001' }, value: 13.4, units: 'DEGREES_CELSIUS' },
  { uuid: U(2), name: 'RAT', attrs: { device_id: 'AHU-1', class: 'returnAirTemp', equipRef: 'AHU-1003001' }, value: 21 },
  { uuid: U(3), name: 'SAT', attrs: { device_id: 'AHU-2', class: 'supplyAirTemp', equipRef: 'AHU-2' }, value: 14 },
];

const edgeDef = (outbound, exportOver = {}, extra = {}) => def({
  edge: Object.assign({
    export: Object.assign({ device: '{{ p.attrs.device_id }}', name: '{{ $lowercase(p.name) }}', group: 'device' }, exportOver),
    outbound,
  }, extra.edge || {}),
}, extra.top || {});

const valuesRoute = (over = {}) => Object.assign({
  name: 'values',
  trigger: ['interval'],
  topic: 'site/{{ group.device }}/values',
  codec: 'j',
  qos: 1,
  payload: { points: [{ $each: '{{ points }}', $as: 'p', n: '{{ p.externalName }}', v: '{{ p.value }}' }] },
}, over);

async function edge(definition, config = {}, o = {}) {
  const clock = createManualClock(NOW);
  const nf = siteNf(clock, o.points || basePoints);
  const r = await makeIntegration(definition, Object.assign({ role: 'edge', select: { layer: 'model', query: {} } }, config), Object.assign({ clock, nf }, o));
  // what went out on connect (fallback snapshot / births); tests start from a clean slate
  r.onConnect = r.conn.published.splice(0).map((p) => p.topic).sort();
  return r;
}

describe('engine exporter', () => {
  it('snapshots points, computes device/externalName and groups by device', async () => {
    const { integ, conn } = await edge(edgeDef([valuesRoute()]));
    const out = await integ.api.publish('values', {});
    expect(out.map((m) => m.topic).sort()).toEqual(['site/AHU-1/values', 'site/AHU-2/values']);
    const a1 = conn.published.find((p) => p.topic === 'site/AHU-1/values');
    expect(JSON.parse(a1.payload.toString())).toEqual({ points: [{ n: 'sat', v: 13.4 }, { n: 'rat', v: 21 }] });
    expect(a1.opts).toMatchObject({ qos: 1 });
  });

  it('groups by integration, point and expression', async () => {
    let r = await edge(edgeDef([valuesRoute({ group: 'integration', topic: 'all' })]));
    let out = await r.integ.api.publish('values', {});
    expect(out).toHaveLength(1);
    expect(out[0].payload.points).toHaveLength(3);
    r = await edge(edgeDef([valuesRoute({ group: 'point', topic: '{{ group.device }}/{{ points[0].externalName }}' })]));
    out = await r.integ.api.publish('values', {});
    expect(out.map((m) => m.topic).sort()).toEqual(['AHU-1/rat', 'AHU-1/sat', 'AHU-2/sat']);
    r = await edge(edgeDef([valuesRoute({ group: '{{ p.attrs.class }}', topic: 'c/{{ group.key }}' })]));
    out = await r.integ.api.publish('values', {});
    expect(out.map((m) => m.topic).sort()).toEqual(['c/returnAirTemp', 'c/supplyAirTemp']);
  });

  it('pages by maxItems and maxBytes', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ uuid: U(10 + i), name: `P${i}`, attrs: { device_id: 'D' }, value: i }));
    let r = await edge(edgeDef([valuesRoute({ paging: { maxItems: 3 } })]), {}, { points: many });
    let out = await r.integ.api.publish('values', {});
    expect(out.map((m) => m.payload.points.length)).toEqual([3, 3, 1]);
    r = await edge(edgeDef([valuesRoute({ paging: { maxBytes: 60 } })]), {}, { points: many });
    out = await r.integ.api.publish('values', {});
    expect(out.length).toBeGreaterThan(1);
    expect(out.every((m) => m.bytes <= 60 || m.payload.points.length === 1)).toBe(true);
    expect(out.flatMap((m) => m.payload.points.map((p) => p.n)).sort()).toEqual(many.map((p) => p.name.toLowerCase()).sort());
  });

  it('applies validation rules: warn publishes, drop withholds', async () => {
    const validation = [{ rule: 'numeric', path: '$.points[*].v' }];
    const pts = [{ uuid: U(1), name: 'A', attrs: { device_id: 'D' }, value: 'oops' }];
    let r = await edge(edgeDef([valuesRoute()], {}, { top: { validation } }), { validate: 'warn' }, { points: pts });
    let out = await r.integ.api.publish('values', {});
    expect(out).toHaveLength(1);
    expect(out[0].valid).toBe(false);
    expect(r.conn.published).toHaveLength(1);
    r = await edge(edgeDef([valuesRoute()], {}, { top: { validation } }), { validate: 'drop' }, { points: pts });
    out = await r.integ.api.publish('values', {});
    expect(out).toHaveLength(0);
    expect(r.conn.published).toHaveLength(0);
    expect(r.integ.exporter.counters.dropped).toBe(2); // the connect snapshot and this publish
  });

  it('joins the mapping: assets by match, point templates by subtype + match', async () => {
    const mapping = {
      assets: [{ device: 'ahu-1003001', match: { equipRef: 'AHU-1003001' }, subtype: 'AHU', site: 'hv', floor: '03', room: 'B2-01', guid: 'ifc://x' }],
      pointTemplates: [
        { subtype: 'AHU', match: { class: 'supplyAirTemp' }, name: 'supply_air_temperature_sensor', units: 'DEGREES_FAHRENHEIT', telemetryType: 'Mechanical' },
        { subtype: 'VAV', match: { class: 'returnAirTemp' }, name: 'never' },
      ],
    };
    const route = valuesRoute({ payload: { asset: '{{ group.asset.guid }}', points: [{ $each: '{{ points }}', $as: 'p', n: '{{ p.externalName }}', t: '{{ p.map.telemetryType }}', u: '{{ p.units }}', room: '{{ p.asset.room }}' }] } });
    const { integ } = await edge(edgeDef([route], { name: '{{ $coalesce(p.map.name, $lowercase(p.name)) }}' }), { mapping });
    const out = await integ.api.publish('values', {});
    const m = out.find((x) => x.topic === 'site/ahu-1003001/values');
    expect(m.payload.asset).toBe('ifc://x');
    expect(m.payload.points).toEqual([
      { n: 'supply_air_temperature_sensor', t: 'Mechanical', u: 'DEGREES_FAHRENHEIT', room: 'B2-01' },
      { n: 'rat', u: null, room: 'B2-01' },
    ]);
    expect(out.map((x) => x.topic)).toContain('site/AHU-2/values');
  });

  it('withholds or suffixes colliding external names', async () => {
    const pts = [
      { uuid: U(1), name: 'Temp', attrs: { device_id: 'D' }, value: 1 },
      { uuid: U(2), name: 'TEMP', attrs: { device_id: 'D' }, value: 2 },
    ];
    let r = await edge(edgeDef([valuesRoute()]), {}, { points: pts });
    let out = await r.integ.api.publish('values', {});
    expect(out[0].payload.points).toEqual([{ n: 'temp', v: 1 }]);
    expect(r.integ.exporter.issues[0].kind).toBe('collision');
    r = await edge(edgeDef([valuesRoute()], { collisions: 'suffix' }), {}, { points: pts });
    out = await r.integ.api.publish('values', {});
    expect(out[0].payload.points.map((p) => p.n)).toEqual(['temp', 'temp_2']);
  });

  it('uses pinned names from the integration and a pinning behavior', async () => {
    const pinner = behavior(() => ({ pinName: (v, name) => (v.uuid === U(2) ? 'frozen_rat' : name) }));
    const { integ } = await edge(edgeDef([valuesRoute()], { pin: true }, { edge: { behaviors: { pin: {} } } }), { pinned: { [U(1)]: 'pinned_sat' } }, { behaviors: { pin: pinner } });
    const out = await integ.api.publish('values', { group: 'AHU-1' });
    expect(out[0].payload.points.map((p) => p.n)).toEqual(['pinned_sat', 'frozen_rat']);
  });

  it('cov fallback publishes changed points of the group when no scheduler is present', async () => {
    const { integ, nf, conn, clock } = await edge(edgeDef([valuesRoute({ trigger: ['cov'] })]));
    await integ.api.publish('values', { group: 'AHU-1' });
    conn.published.length = 0;
    nf.emitUpdate(U(2), 22.5);
    await flush();
    clock.advance(1);
    await flush();
    expect(conn.published).toHaveLength(1);
    expect(JSON.parse(conn.published[0].payload.toString())).toEqual({ points: [{ n: 'rat', v: 22.5 }] });
    expect(integ.exporter.views.get(U(2)).value).toBe(22.5);
  });

  it('interval fallback timer, connect/birth on connect and event:<name> triggers', async () => {
    const routes = [
      valuesRoute({ name: 'iv', trigger: ['interval'], topic: 'iv/{{ group.device }}' }),
      valuesRoute({ name: 'birth', trigger: ['birth'], topic: 'birth/{{ group.device }}' }),
      valuesRoute({ name: 'ev', trigger: ['event:poke'], topic: 'ev/{{ group.device }}/{{ event.n }}' }),
    ];
    const { integ, conn, clock, onConnect } = await edge(edgeDef(routes), { intervalMs: 5000 });
    // connected at start → births, plus a full snapshot of the interval route (no scheduler)
    expect(onConnect).toEqual(['birth/AHU-1', 'birth/AHU-2', 'iv/AHU-1', 'iv/AHU-2']);
    clock.advance(5000);
    await flush();
    expect(conn.published.map((p) => p.topic).sort()).toEqual(['iv/AHU-1', 'iv/AHU-2']);
    conn.published.length = 0;
    integ.api.emit('poke', { n: 7 });
    await flush();
    expect(conn.published.map((p) => p.topic).sort()).toEqual(['ev/AHU-1/7', 'ev/AHU-2/7']);
  });

  it('leaves interval/cov/heartbeat to a scheduler behavior and feeds it updates', async () => {
    const updates = [];
    let api;
    const sched = { name: 'scheduler', roles: ['edge'], create: (o, a) => { api = a; return { triggers: ['interval', 'cov', 'heartbeat'], onPointUpdate: (v) => updates.push(v.uuid) }; } };
    const { conn, nf, clock } = await edge(edgeDef([valuesRoute({ trigger: ['interval', 'cov'] })], {}, { edge: { behaviors: { scheduler: {} } } }), {}, { behaviors: { scheduler: sched } });
    expect(api.routes().map((r) => [r.name, r.triggers])).toEqual([['values', ['interval', 'cov']]]);
    expect(api.groups('values').map((g) => g.key).sort()).toEqual(['AHU-1', 'AHU-2']);
    nf.emitUpdate(U(1), 1);
    await flush();
    clock.advance(120000);
    await flush();
    expect(updates).toEqual([U(1)]);
    expect(conn.published).toHaveLength(0);
    await api.publish('values', { group: { key: 'AHU-1', device: 'AHU-1' }, trigger: 'heartbeat' });
    expect(conn.published.map((p) => p.topic)).toEqual(['site/AHU-1/values']);
  });

  it('beforeRender vars and skip, afterPublish, and properties', async () => {
    let seq = 0;
    const published = [];
    const b = behavior(() => ({
      beforeRender: (route, ctx) => (ctx.group.device === 'AHU-2' ? { skip: true } : { vars: { seq: seq++ } }),
      afterPublish: (route, m) => published.push(m.topic),
    }));
    const route = valuesRoute({ payload: { seq: '{{ seq }}' }, properties: { contentType: 'application/json' } });
    const { integ: i2, conn: c2 } = await edge(edgeDef([route], {}, { edge: { behaviors: { b: {} } } }), {}, { behaviors: { b } });
    await i2.api.publish('values', {});
    // seq 0 went out with the connect snapshot
    expect(c2.published.map((p) => [p.topic, JSON.parse(p.payload.toString()).seq, p.opts.properties])).toEqual([['site/AHU-1/values', 1, { contentType: 'application/json' }]]);
    expect(published).toEqual(['site/AHU-1/values', 'site/AHU-1/values']);
  });

  it('publishRaw encodes trees with a codec and sends buffers as-is', async () => {
    const { integ, conn } = await edge(edgeDef([valuesRoute()]));
    await integ.api.publishRaw({ topic: 'raw/1', payload: { a: 1 }, codec: 'j', qos: 0 });
    await integ.api.publishRaw({ topic: 'raw/2', payload: Buffer.from('xyz') });
    expect(conn.published.map((p) => [p.topic, p.payload.toString()])).toEqual([['raw/1', '{"a":1}'], ['raw/2', 'xyz']]);
  });

  it('refuses to start when the connection violates protocol constraints', async () => {
    const d = edgeDef([valuesRoute()], {}, { top: { connection: { protocolVersions: ['3.1.1'], minQos: 1 } } });
    await expect(edge(d, {}, { profile: { id: 'c1', protocolVersion: '5', publish: { qos: 0 } } })).rejects.toThrow(/MQTT 5 is not allowed.*qos 0 is below/);
  });
});
