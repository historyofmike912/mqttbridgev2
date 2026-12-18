// Electracom review fixes: broker writes kept by interval-only configs, units overrides written as
// symbols, float32 noise, Preview showing the write policy's decision, writes below a higher-priority
// command reported as overridden, last_config source, repeated configs, device id case and the
// gateway state opt-in. Real Integration over the NF fake and a manual clock.
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { ProtocolRegistry } = require('../../lib/protocol');
const { makeIntegration, flush, NOW } = require('./engine-helpers.js');
const { builtins } = require('../../lib/template/functions');
const { importMapping } = require('../../lib/mapping');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let def;
beforeAll(async () => {
  const reg = new ProtocolRegistry({ dirs: [path.join(root, 'protocols'), path.join(root, 'protocols/examples')] });
  await reg.load();
  def = reg.get('udmi-electracom');
});

const settle = async () => { await flush(10); };
const json = (m) => JSON.parse(m.payload.toString());
const T = 'hv/bms/03/ahu-1003001/config';
const cfg = (ts, pointset) => JSON.stringify({ timestamp: ts, version: '1.5.2', pointset });
const mapping = {
  assets: [{ device: 'ahu-1003001', match: { equipRef: 'AHU 1' }, site: 'hv', system: 'bms', floor: '3' }],
  pointTemplates: [
    { match: { name: 'Supply Air Temp' }, name: 'supply_air_temp', units: '°C' },
    { match: { name: 'Supply Air Temp Setpoint' }, name: 'supply_air_temp_setpoint', units: 'ppm', writable: true },
  ],
};

async function mk(params = {}) {
  const r = await makeIntegration(def, { role: 'edge', params: Object.assign({ relinquish_after: '30m' }, params), mapping });
  const base = { layer: 'hpl:bacnet:1', layers: { model: { equipRef: 'AHU 1' } } };
  r.nf.addPoints([
    Object.assign({}, base, { uuid: 'p-sat', name: 'Supply Air Temp', units: 'DEGREES_CELSIUS', value: 73.27999877929688, writable: false }),
    Object.assign({}, base, { uuid: 'p-sp', name: 'Supply Air Temp Setpoint', units: 'DEGREES_CELSIUS', value: 13, writable: true }),
  ]);
  await r.integ.exporter.loadSnapshot(await r.integ.exporter.selection());
  return r;
}
const deliver = async ({ conn, clock }, payload) => { conn.deliver(T, payload); await settle(); clock.advance(7000); await settle(); };
const wbOf = (integ) => integ.behaviorInstances.find((b) => b.name === 'writeback').instance;

describe('electracom: a config that leaves a point out', () => {
  it('keeps the broker write by default (an interval-only config), and value null releases it', async () => {
    const r = await mk();
    await deliver(r, cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 20 } } }));
    await deliver(r, cfg('2026-06-22T14:05:00.000Z', { sample_rate_sec: 300 }));
    expect(r.nf.effective('p-sp')).toMatchObject({ value: 20 });
    const sched = r.integ.behaviorInstances.find((b) => b.name === 'scheduler').instance;
    expect(sched.rates('pointset', 'ahu-1003001').fullEvery).toBe(300000);
    await deliver(r, cfg('2026-06-22T14:06:00.000Z', { points: { supply_air_temp_setpoint: { value: null } } }));
    expect(r.nf.effective('p-sp')).toBeNull();
    await r.integ.stop();
  });

  it('releases it with release_omitted on (config as the full document)', async () => {
    const r = await mk({ release_omitted: true });
    await deliver(r, cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 20 } } }));
    await deliver(r, cfg('2026-06-22T14:05:00.000Z', { sample_rate_sec: 300 }));
    expect(r.nf.effective('p-sp')).toBeNull();
    await r.integ.stop();
  });
});

describe('electracom: payload values and units', () => {
  it('present_value has no float32 noise; units overrides written as symbols reach metadata', async () => {
    const r = await mk();
    const pv = await r.integ.preview({ device: 'ahu-1003001' });
    const ps = pv.publishes.find((m) => m.route === 'pointset');
    const md = pv.publishes.find((m) => m.route === 'metadata');
    expect(ps.payload.points.supply_air_temp.present_value).toBe(73.28);
    expect(md.payload.pointset.points).toEqual({ supply_air_temp: { units: 'degrees_celsius' }, supply_air_temp_setpoint: { units: 'parts_per_million' } });
    expect(pv.publishes.find((m) => m.route === 'gateway_state')).toBeUndefined();
    await r.integ.stop();
  });

  it('decimals rounds present_value', async () => {
    const r = await mk({ decimals: 0 });
    const pv = await r.integ.preview({ device: 'ahu-1003001', route: 'pointset' });
    expect(pv.publishes[0].payload.points.supply_air_temp.present_value).toBe(73);
    await r.integ.stop();
  });

  it('$tidy', () => {
    expect(builtins.tidy(73.27999877929688)).toBe(73.28);
    expect(builtins.tidy(358.1960144042969)).toBe(358.196);
    expect(builtins.tidy(0.1 + 0.2)).toBe(0.1 + 0.2); // a double, not a float32: unchanged
    expect(builtins.tidy(21)).toBe(21);
    expect(builtins.tidy(13.456, 1)).toBe(13.5);
    expect(builtins.tidy('on')).toBe('on');
    expect(builtins.tidy(null)).toBeNull();
  });

  it('the mapping import warns about units it does not know', () => {
    const { warnings } = importMapping({ point_templates: 'subtype,name,units\nAHU,a,°C\nAHU,b,furlongs\n' });
    expect(warnings).toContainEqual(expect.stringMatching(/row 3: units "furlongs" not recognized/));
    expect(warnings.filter((w) => /units/.test(w))).toHaveLength(1);
  });
});

describe('electracom: preview shows what the write policy would do', () => {
  it('refuses read-only points and reports priority and lifetime for the others', async () => {
    const r = await mk();
    const pv = await r.integ.preview({ inbound: { topic: T, payload: JSON.parse(cfg('2026-06-22T15:00:00.000Z', { points: { supply_air_temp: { value: 10 }, supply_air_temp_setpoint: { value: 21 } } })) } });
    const ws = Object.fromEntries(pv.writes.map((w) => [w.target, w]));
    expect(ws.supply_air_temp.refused).toMatch(/not writable|not allowed/);
    expect(ws.supply_air_temp_setpoint.refused).toBeUndefined();
    expect(ws.supply_air_temp_setpoint).toMatchObject({ lifetimeMs: 1800000, context: 'electracom:ahu-1003001' });
    expect(ws.supply_air_temp_setpoint.priority).toBeGreaterThan(0);
    expect(r.nf.effective('p-sp')).toBeNull(); // nothing written
    await r.integ.stop();
  });

  it('shows the kill switch', async () => {
    const r = await mk({ writeback_enabled: false });
    const pv = await r.integ.preview({ inbound: { topic: T, payload: JSON.parse(cfg('2026-06-22T15:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 21 } } })) } });
    expect(pv.writes[0].refused).toMatch(/disabled/);
    await r.integ.stop();
  });
});

describe('electracom: a write below a higher-priority command', () => {
  it('is overridden (not applied) until that command ends, then applied', async () => {
    const r = await mk();
    r.nf.externalWrite('p-sp', 22, { priority: 8, name: 'bms' });
    await settle();
    await deliver(r, cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 21 } } }));
    const wb = wbOf(r.integ);
    const st = wb.state('ahu-1003001', 'supply_air_temp_setpoint');
    expect(st.value_state).toBe('overridden');
    expect(st.status.message).toMatch(/holds priority 8/);
    const bms = r.nf.activeCommands().find((c) => c.activeWrites.some((w) => w.priority === 8));
    r.nf.externalRelease(bms.id);
    await settle(); await settle();
    expect(wb.state('ahu-1003001', 'supply_air_temp_setpoint').value_state).toBe('applied');
    expect(r.nf.effective('p-sp')).toMatchObject({ value: 21 });
    await r.integ.stop();
  });
});

describe('electracom: config bookkeeping and naming', () => {
  it('last_config_from: received uses the time the config was applied', async () => {
    const r = await mk({ last_config_from: 'received', timezone: 'UTC' });
    r.clock.advance(60000);
    r.conn.deliver(T, cfg('2026-06-22T14:00:00.000Z', { sample_rate_sec: 300 }));
    await settle(); r.clock.advance(2000); await settle();
    const st = r.conn.published.filter((m) => /\/state$/.test(m.topic)).map(json).pop();
    expect(Date.parse(st.system.last_config)).toBe(NOW + 60000);
    await r.integ.stop();
  });

  it('a config with the same timestamp but new content applies; the identical one is ignored', async () => {
    const r = await mk();
    await deliver(r, cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 20 } } }));
    await deliver(r, cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 23 } } }));
    expect(r.nf.effective('p-sp')).toMatchObject({ value: 23 });
    const pv = await r.integ.preview({ inbound: { topic: T, payload: JSON.parse(cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 23 } } })) } });
    expect(pv.writes).toEqual([]);
    expect(pv.errors[0].message).toMatch(/repeats/);
    await r.integ.stop();
  });

  it('apply_repeated_config applies the identical config again', async () => {
    const r = await mk({ apply_repeated_config: true });
    const pv0 = await r.integ.preview({ inbound: { topic: T, payload: JSON.parse(cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 20 } } })) } });
    expect(pv0.writes).toHaveLength(1);
    await deliver(r, cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 20 } } }));
    const pv = await r.integ.preview({ inbound: { topic: T, payload: JSON.parse(cfg('2026-06-22T14:00:00.000Z', { points: { supply_air_temp_setpoint: { value: 20 } } })) } });
    expect(pv.writes).toHaveLength(1);
    await r.integ.stop();
  });

  it('device_case lowers device ids taken from the BMS', async () => {
    const r = await makeIntegration(def, { role: 'edge', params: { device_case: 'lower', site: 'hv' } });
    r.nf.addPoints([{ uuid: 'q1', layer: 'hpl:bacnet:1', name: 'SAT SP', value: 1, writable: true, layers: { model: { equipRef: 'AHU-31' } } }]);
    await r.integ.exporter.loadSnapshot(await r.integ.exporter.selection());
    const pv = await r.integ.preview({ route: 'pointset' });
    expect(pv.publishes[0].topic).toBe('hv/bms/ahu-31/events/pointset');
    await r.integ.stop();
  });
});
