// End-to-end behavior tests for the UDMI, Electracom, SDLT and generic-json
// definitions: real Integration, router, exporter and behaviors over the NF
// fake, a recording connection and a manual clock.
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { ProtocolRegistry } = require('../../lib/protocol');
const { createRules } = require('../../lib/protocol/rules');
const { makeIntegration, flush, NOW, nfFake, createManualClock, JsonStore } = require('./engine-helpers.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let reg;
beforeAll(async () => {
  reg = new ProtocolRegistry({ dirs: [path.join(root, 'protocols'), path.join(root, 'protocols/examples')] });
  await reg.load();
});

const json = (m) => JSON.parse(m.payload.toString());
const byTopic = (conn, re) => conn.published.filter((m) => re.test(m.topic));
const settle = async () => { await flush(10); };

function seedAhu(nf, extra = []) {
  const base = { layer: 'hpl:bacnet:1', layers: { model: { equipRef: 'AHU 1' } } };
  nf.addPoints([
    Object.assign({}, base, { uuid: 'p-sat', name: 'Supply Air Temp', units: 'DEGREES_CELSIUS', value: 13.4, writable: false, attrs: { type: 'OBJECT_ANALOG_INPUT', instance: '1' } }),
    Object.assign({}, base, { uuid: 'p-sp', name: 'Supply Air Temp Setpoint', units: 'DEGREES_CELSIUS', value: 13, writable: true, attrs: { type: 'OBJECT_ANALOG_VALUE', instance: '2' } }),
    ...extra,
  ]);
}

describe('udmi edge: config → writeback → state', () => {
  it('names devices/points like src/udmi, applies set_value through the command service and reports value_state', async () => {
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('udmi'), { role: 'edge', params: { registry_id: 'ZZ-TEST', writeback_enabled: true } }, {
      nf: undefined,
      clock: undefined,
    }).catch((e) => { throw e; });
    // makeIntegration started with no points; seed and reload the snapshot
    seedAhu(nf);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    const views = integ.exporter.pointList();
    expect(views.map((v) => [v.device, v.externalName]).sort()).toEqual([['AHU-1', 'supply_air_temp'], ['AHU-1', 'supply_air_temp_setpoint']]);

    conn.deliver('/r/ZZ-TEST/d/AHU-1/config', JSON.stringify({
      version: '1.5.2', timestamp: '2024-10-08T15:00:00.000Z',
      pointset: { sample_rate_sec: 60, points: { supply_air_temp: {}, supply_air_temp_setpoint: { set_value: 21 } } },
    }));
    await settle();
    for (let i = 0; i < 7; i++) { clock.advance(1000); await settle(); } // point_error_window:6s
    expect(nf.effective('p-sp')).toMatchObject({ value: 21, priority: 10 });
    const cmd = nf.activeCommands().find((c) => c.name === 'udmi:AHU-1');
    expect(cmd).toBeTruthy();

    clock.advance(2000); await settle();
    const states = byTopic(conn, /AHU-1\/state$/).map(json);
    const last = states[states.length - 1];
    expect(last.system.last_config).toBe('2024-10-08T15:00:00.000Z');
    expect(last.pointset.points.supply_air_temp_setpoint).toMatchObject({ units: 'Degrees-Celsius', value_state: 'applied' });
    expect(last.pointset.state_etag).not.toBe('00000000');
    const v = createRules([{ rule: 'json_schema', schema: 'udmi/1.5.2/state.json' }]);
    expect(await v.check(last)).toEqual([]);
    // state publishes are >= 1 s apart
    const times = byTopic(conn, /AHU-1\/state$/).map((m) => m.ts);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(1000);

    // the next config (matching etag, no set_value) relinquishes: full desired-state document
    conn.deliver('/r/ZZ-TEST/d/AHU-1/config', JSON.stringify({
      version: '1.5.2', timestamp: '2024-10-08T15:10:00.000Z',
      pointset: { state_etag: last.pointset.state_etag, points: { supply_air_temp: {}, supply_air_temp_setpoint: {} } },
    }));
    await settle(); clock.advance(7000); await settle();
    expect(nf.priorityArray('p-sp')).toEqual({});
    await integ.stop();
  });

  it('an unknown configured point is reported invalid in state; pointset honours the selection', async () => {
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('udmi'), { role: 'edge', params: { registry_id: 'ZZ-TEST' } });
    seedAhu(nf);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    conn.deliver('/r/ZZ-TEST/d/AHU-1/config', JSON.stringify({ version: '1.5.2', timestamp: '2024-10-08T15:00:00.000Z', pointset: { points: { supply_air_temp: {}, bogus: {} } } }));
    await settle(); clock.advance(1500); await settle();
    const st = json(byTopic(conn, /AHU-1\/state$/).pop());
    expect(Object.keys(st.pointset.points).sort()).toEqual(['bogus', 'supply_air_temp']);
    expect(st.pointset.points.bogus.status.category).toBe('pointset.point.invalid');
    await integ.exporter.publishRoute('pointset', { trigger: 'interval' });
    const ps = json(byTopic(conn, /AHU-1\/events\/pointset$/).pop());
    expect(ps.points).toEqual({ supply_air_temp: { present_value: 13.4 } });
    await integ.stop();
  });

  it('writes are refused while writeback is disabled (default), and the state says invalid', async () => {
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('udmi'), { role: 'edge', params: { registry_id: 'ZZ-TEST' } });
    seedAhu(nf);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    conn.deliver('/r/ZZ-TEST/d/AHU-1/config', JSON.stringify({ version: '1.5.2', timestamp: '2024-10-08T15:00:00.000Z', pointset: { points: { supply_air_temp_setpoint: { set_value: 30 } } } }));
    await settle(); clock.advance(1500); await settle();
    expect(nf.priorityArray('p-sp')).toEqual({});
    const st = json(byTopic(conn, /AHU-1\/state$/).pop());
    expect(st.pointset.points.supply_air_temp_setpoint.value_state).toBe('invalid');
    await integ.stop();
  });
});

describe('udmi host: NF write → config set_value → state ack', () => {
  it('ingests, publishes the full config retained, and confirms from value_state', async () => {
    const { integ, conn, clock } = await makeIntegration(reg.get('udmi'), { role: 'host', params: {} });
    conn.deliver('/r/ZZ-TEST/d/AHU-1/events/pointset', JSON.stringify({ version: '1.5.2', timestamp: '2024-10-08T15:06:40.000Z', points: { supply_air_temperature_setpoint: { present_value: 13 } } }));
    await settle();
    const uuid = '29483e72-ce75-3736-87c5-3a3131d5cb72';
    expect(integ.ownsPoint(uuid)).toBe(true);

    const pending = integ.handleDriverWrites([{ uuid, value: 21, priority: 8 }]);
    await settle();
    const cfgMsg = byTopic(conn, /\/r\/ZZ-TEST\/d\/AHU-1\/config$/).pop();
    expect(cfgMsg.opts).toMatchObject({ qos: 1, retain: true });
    const cfg = json(cfgMsg);
    expect(cfg.pointset.points).toEqual({ supply_air_temperature_setpoint: { set_value: 21 } });
    const v = createRules([{ rule: 'json_schema', schema: 'udmi/1.5.2/config.json' }]);
    expect(await v.check(cfg)).toEqual([]);

    // device acknowledges via state
    conn.deliver('/r/ZZ-TEST/d/AHU-1/state', JSON.stringify({
      version: '1.5.2', timestamp: '2024-10-08T15:06:41.000Z',
      system: { hardware: { make: 'A', model: 'B' }, software: {}, serial_no: '1', last_config: cfg.timestamp, operation: { operational: true } },
      pointset: { points: { supply_air_temperature_setpoint: { units: 'Degrees-Celsius', value_state: 'applied' } } },
    }));
    await settle();
    expect(await pending).toEqual([]);

    // a failing device report fails the write
    const p2 = integ.handleDriverWrites([{ uuid, value: 99 }]);
    await settle();
    conn.deliver('/r/ZZ-TEST/d/AHU-1/state', JSON.stringify({
      version: '1.5.2', timestamp: '2024-10-08T15:06:42.000Z',
      system: { hardware: { make: 'A', model: 'B' }, software: {}, serial_no: '1', last_config: cfg.timestamp, operation: { operational: true } },
      pointset: { points: { supply_air_temperature_setpoint: { value_state: 'invalid', status: { message: 'out of range', category: 'pointset.point.invalid', level: 500, timestamp: 'x' } } } },
    }));
    await settle();
    expect((await p2)[0]).toMatchObject({ uuid, message: 'out of range' });

    // no ack at all: timeout
    const p3 = integ.handleDriverWrites([{ uuid, value: 22 }]);
    await settle(); clock.advance(31000); await settle();
    expect((await p3)[0].message).toMatch(/confirmation/);
    await integ.stop();
  });

  it('honours the ingest registry filter', async () => {
    const { integ, conn, nf } = await makeIntegration(reg.get('udmi'), { role: 'host', params: { ingest_registry: 'ONLY' } });
    conn.deliver('/r/OTHER/d/X/events/pointset', JSON.stringify({ version: '1.5.2', timestamp: '2024-10-08T15:06:40.000Z', points: { a: { present_value: 1 } } }));
    conn.deliver('/r/ONLY/d/X/events/pointset', JSON.stringify({ version: '1.5.2', timestamp: '2024-10-08T15:06:40.000Z', points: { a: { present_value: 1 } } }));
    await settle();
    const ups = (nf.calls.upsert || []).flat();
    expect(ups.map((p) => p.attrs.udmi_registry)).toEqual(['ONLY']);
    await integ.stop();
  });
});

describe('electracom: config value writes with relinquish TTL and rates', () => {
  it('writes `value` with a command lifetime from relinquish_after and adopts sample_rate_sec', async () => {
    const mapping = { assets: [{ device: 'ahu-1003001', match: { equipRef: 'AHU 1' }, site: 'hv', system: 'bms', floor: '3' }] };
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: '30m' }, mapping });
    seedAhu(nf);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    expect(integ.exporter.pointList().map((v) => v.device)).toEqual(['ahu-1003001', 'ahu-1003001']);
    const sched = integ.behaviorInstances.find((b) => b.name === 'scheduler').instance;
    conn.deliver('hv/bms/03/ahu-1003001/config', JSON.stringify({ timestamp: '2026-06-22T14:00:00.023Z', version: '1.5.2', pointset: { sample_rate_sec: 600, points: { supply_air_temp_setpoint: { value: 20 } } } }));
    await settle(); clock.advance(7000); await settle();
    expect(nf.effective('p-sp')).toMatchObject({ value: 20 });
    const cmd = nf.activeCommands().find((c) => c.name === 'electracom:ahu-1003001');
    expect(cmd.expiresAt - NOW).toBeGreaterThan(29 * 60000);
    expect(cmd.expiresAt - NOW).toBeLessThanOrEqual(30 * 60000 + 7000);
    expect(sched.rates('pointset', 'ahu-1003001').fullEvery).toBe(600000);
    expect(sched.rates('metadata', 'ahu-1003001').fullEvery).toBe(600000);
    const st = json(byTopic(conn, /^hv\/bms\/03\/ahu-1003001\/state$/).pop());
    expect(st.system.last_config).toBe('2026-06-22T15:00:00.023+01:00');
    await integ.stop();
  });

  it('on start, forgets config state left by devices it does not export (state from a public broker)', async () => {
    const mapping = { assets: [{ device: 'ahu-1003001', match: { equipRef: 'AHU 1' }, site: 'hv', system: 'bms', floor: '3' }] };
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    seedAhu(nf);
    const rec = (ts) => ({ config: { timestamp: ts }, last_config: ts, received: NOW - 1000, points: null, rates: {}, statuses: {} });
    const devices = { 'ahu-1003001': rec('2026-06-22T14:00:00.023Z') };
    for (let i = 0; i < 50; i++) devices[`stranger_${i}`] = rec('2026-01-01T00:00:00.000Z');
    const store = new JsonStore({ file: null, clock, initial: { config_apply: { devices } } });
    const { integ } = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', mapping }, { nf, clock, store });
    await settle();
    expect(Object.keys((await store.get('config_apply')).devices)).toEqual(['ahu-1003001']);
    const ca = integ.behaviorInstances.find((b) => b.name === 'config_apply').instance;
    expect(ca.functions().udmiLastConfig('ahu-1003001')).toBe('2026-06-22T14:00:00.023Z');
    await integ.stop();
  });

  it('the kill switch refuses broker writes', async () => {
    const mapping = { assets: [{ device: 'ahu-1003001', match: { equipRef: 'AHU 1' }, site: 'hv', system: 'bms', floor: '3' }] };
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { writeback_enabled: false }, mapping });
    seedAhu(nf);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    conn.deliver('hv/bms/03/ahu-1003001/config', JSON.stringify({ timestamp: '2026-06-22T14:00:00.023Z', version: '1.5.2', pointset: { points: { supply_air_temp_setpoint: { value: 20 } } } }));
    await settle(); clock.advance(7000); await settle();
    expect(nf.priorityArray('p-sp')).toEqual({});
    await integ.stop();
  });

  const ecMapping = { assets: [{ device: 'ahu-1003001', match: { equipRef: 'AHU 1' }, site: 'hv', system: 'bms', floor: '3' }] };
  const ecConfig = (ts, value) => JSON.stringify({ timestamp: ts, version: '1.5.2', pointset: { points: { supply_air_temp_setpoint: { value } } } });
  const ecWrites = (nf) => (nf.calls.write || []).length;

  it('a replayed config (same or older timestamp) is not applied again after its write was released', async () => {
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: '5m' }, mapping: ecMapping });
    seedAhu(nf);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T14:00:00.000Z', 20));
    await settle(); clock.advance(7000); await settle();
    expect(nf.effective('p-sp')).toMatchObject({ value: 20 });
    expect(ecWrites(nf)).toBe(1);
    clock.advance(6 * 60000); await settle(); // TTL released the write
    expect(nf.priorityArray('p-sp')).toEqual({});
    // the broker redelivers the retained config (reconnect), and an older one arrives late
    conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T14:00:00.000Z', 20));
    conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T13:00:00.000Z', 19));
    await settle(); clock.advance(7000); await settle();
    expect(ecWrites(nf)).toBe(1);
    expect(nf.priorityArray('p-sp')).toEqual({});
    // a dry run says why
    const pv = await integ.preview({ inbound: { topic: 'hv/bms/03/ahu-1003001/config', payload: JSON.parse(ecConfig('2026-06-22T14:00:00.000Z', 20)) } });
    expect(pv.writes).toEqual([]);
    expect(pv.errors[0]).toMatchObject({ code: 'E_DROPPED', message: expect.stringMatching(/not newer/) });
    // a newer config applies
    conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T15:00:00.000Z', 21));
    await settle(); clock.advance(7000); await settle();
    expect(nf.effective('p-sp')).toMatchObject({ value: 21 });
    await integ.stop();
  });

  it('turning the kill switch off releases the writes still held when the integration restarts', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    const store = new JsonStore({ file: null, clock });
    seedAhu(nf);
    const first = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: 0 }, mapping: ecMapping }, { clock, nf, store });
    first.conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T14:00:00.000Z', 20));
    await settle(); clock.advance(7000); await settle();
    expect(nf.effective('p-sp')).toMatchObject({ value: 20 });
    await first.integ.stop();
    // the operator turns broker writes off; the integration restarts with the same state
    const second = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: 0, writeback_enabled: false }, mapping: ecMapping }, { clock, nf, store });
    await settle();
    expect(nf.priorityArray('p-sp')).toEqual({});
    expect(nf.activeCommands().find((c) => c.name === 'electracom:ahu-1003001')).toBeFalsy();
    const wb = second.integ.behaviorInstances.find((b) => b.name === 'writeback').instance;
    expect(wb.status()).toMatchObject({ enabled: false, held: 0 });
    await second.integ.stop();
  });

  it('a write after relinquish_after changed to 0 does not expire with the command started under the old TTL', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    const store = new JsonStore({ file: null, clock });
    seedAhu(nf);
    const first = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: '5m' }, mapping: ecMapping }, { clock, nf, store });
    first.conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T14:00:00.000Z', 20));
    await settle(); clock.advance(7000); await settle();
    await first.integ.stop();
    clock.advance(4 * 60000); // the old command has about a minute left
    const second = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: 0 }, mapping: ecMapping }, { clock, nf, store });
    second.conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T15:00:00.000Z', 21));
    await settle(); clock.advance(7000); await settle();
    expect(nf.effective('p-sp')).toMatchObject({ value: 21 });
    clock.advance(10 * 60000); await settle(); // well past the old command's expiry
    expect(nf.effective('p-sp')).toMatchObject({ value: 21 });
    await second.integ.stop();
  });

  it('a write after relinquish_after changed from 0 to a TTL expires with the new TTL (extendOnWrite off)', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    const store = new JsonStore({ file: null, clock });
    seedAhu(nf);
    const first = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: 0 }, mapping: ecMapping }, { clock, nf, store });
    first.conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T14:00:00.000Z', 20));
    await settle(); clock.advance(7000); await settle();
    await first.integ.stop();
    const second = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: '5m' }, writePolicy: { extendOnWrite: false }, mapping: ecMapping }, { clock, nf, store });
    second.conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T15:00:00.000Z', 21));
    await settle(); clock.advance(7000); await settle();
    expect(nf.effective('p-sp')).toMatchObject({ value: 21 });
    clock.advance(6 * 60000); await settle();
    expect(nf.priorityArray('p-sp')).toEqual({});
    await second.integ.stop();
  });

  it('a write held without a TTL is released after the TTL once relinquish_after is set (no new write needed)', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    const store = new JsonStore({ file: null, clock });
    seedAhu(nf);
    const first = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: 0 }, mapping: ecMapping }, { clock, nf, store });
    first.conn.deliver('hv/bms/03/ahu-1003001/config', ecConfig('2026-06-22T14:00:00.000Z', 20));
    await settle(); clock.advance(7000); await settle();
    await first.integ.stop();
    const second = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', params: { relinquish_after: '5m' }, mapping: ecMapping }, { clock, nf, store });
    await settle();
    expect(nf.effective('p-sp')).toMatchObject({ value: 20 }); // still held
    clock.advance(5 * 60000 + 1000); await settle();
    expect(nf.priorityArray('p-sp')).toEqual({});
    await second.integ.stop();
  });

  it('a point-template name imported after the first run replaces the pinned name', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    const store = new JsonStore({ file: null, clock });
    seedAhu(nf);
    const first = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', mapping: ecMapping }, { clock, nf, store });
    expect(first.integ.exporter.pointList().find((v) => v.uuid === 'p-sp').externalName).toBe('supply_air_temp_setpoint');
    await first.integ.stop();
    const mapping = Object.assign({}, ecMapping, { pointTemplates: [{ match: { type: 'OBJECT_ANALOG_VALUE' }, name: 'supply_air_temperature_setpoint', writable: true }] });
    const second = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', mapping }, { clock, nf, store });
    const names = second.integ.exporter.pointList().map((v) => [v.uuid, v.externalName]).sort();
    expect(names).toEqual([['p-sat', 'supply_air_temp'], ['p-sp', 'supply_air_temperature_setpoint']]);
    await second.integ.stop();
    // without the template the mapped name stays (it is pinned now); an NF rename does not change it either
    const third = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', mapping: ecMapping }, { clock, nf, store });
    expect(third.integ.exporter.pointList().find((v) => v.uuid === 'p-sp').externalName).toBe('supply_air_temperature_setpoint');
    await third.integ.stop();
  });

  it('re-running the selection picks up a point re-tagged in NF after start (its template now matches)', async () => {
    const mapping = Object.assign({}, ecMapping, { pointTemplates: [{ match: { class: 'sat-sp' }, name: 'supply_air_temperature_setpoint', writable: true }] });
    const { integ, nf } = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', mapping });
    seedAhu(nf);
    await integ.exporter.reselect();
    expect(integ.exporter.pointList().find((v) => v.uuid === 'p-sp').externalName).toBe('supply_air_temp_setpoint');
    expect((await integ.exporter.reselect()).changed).toEqual([]); // nothing changed: no churn
    // the engineer tags the point in NF; the next reselect sees it
    seedAhu(nf, []);
    nf.addPoints([{ uuid: 'p-sp', layer: 'hpl:bacnet:1', layers: { model: { equipRef: 'AHU 1', class: 'sat-sp' } }, name: 'Supply Air Temp Setpoint', units: 'DEGREES_CELSIUS', value: 13, writable: true, attrs: { type: 'OBJECT_ANALOG_VALUE', instance: '2' } }]);
    const r = await integ.exporter.reselect();
    expect(r.changed).toEqual(['p-sp']);
    const v = integ.exporter.pointList().find((x) => x.uuid === 'p-sp');
    expect(v.externalName).toBe('supply_air_temperature_setpoint');
    expect(v.value).toBe(13);
    await integ.stop();
  });

  it('publishes pointset and metadata as soon as it connects, not one sample_rate_sec later', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    seedAhu(nf);
    const { integ, conn } = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', mapping: ecMapping }, { clock, nf });
    await settle();
    expect(byTopic(conn, /^hv\/bms\/03\/ahu-1003001\/events\/pointset$/)).toHaveLength(1);
    expect(byTopic(conn, /^hv\/bms\/03\/ahu-1003001\/metadata$/)).toHaveLength(1);
    await integ.stop();
  });

  it('a broker sample_rate_sec below the scheduler floor is clamped', async () => {
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('udmi-electracom'), { role: 'edge', mapping: ecMapping });
    seedAhu(nf);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    await integ.exporter.reselect();
    const sched = integ.behaviorInstances.find((b) => b.name === 'scheduler').instance;
    conn.deliver('hv/bms/03/ahu-1003001/config', JSON.stringify({ timestamp: '2026-06-22T14:00:00.000Z', version: '1.5.2', pointset: { sample_rate_sec: 0.001, points: {} } }));
    await settle();
    expect(sched.rates('pointset', 'ahu-1003001').fullEvery).toBe(1000);
    const before = byTopic(conn, /events\/pointset$/).length;
    for (let i = 0; i < 10; i++) { clock.advance(100); await settle(); }
    expect(byTopic(conn, /events\/pointset$/).length - before).toBeLessThanOrEqual(2);
    await integ.stop();
  });
});

describe('ms-sdlt: names, numeric values, heartbeat', () => {
  it('sanitizes and pins tag names, coerces discrete values and heartbeats within 60 s', async () => {
    const { integ, nf, conn, clock } = await makeIntegration(reg.get('ms-sdlt'), {
      role: 'edge', params: { site_name: 'LP_DC', shape: 'a', tag_prefix: 'LP.' }, select: { query: {} },
      mapping: { pointTemplates: [{ match: { name: 'MSB Summary Alarm' }, telemetryType: 'Electrical', kind: 'alarm', polarity: 'normal' }] },
    });
    nf.addPoints([
      { uuid: 'k1', name: 'PDU Input, kWh?', layer: 'hpl:bacnet:1', layers: { model: { equipRef: 'PDU=1' } }, value: 4603563.52 },
      { uuid: 'k2', name: 'MSB Summary Alarm', layer: 'hpl:bacnet:1', layers: { model: { equipRef: 'MSB' } }, value: true },
    ]);
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    const names = integ.exporter.pointList().map((v) => v.externalName).sort();
    expect(names).toEqual(['LP.MSB.MSB_Summary_Alarm', 'LP.PDU_1.PDU_Input__kWh_']);
    const sched = integ.behaviorInstances.find((b) => b.name === 'scheduler').instance;
    sched.refreshGroups();
    clock.advance(55000); await settle();
    const msgs = byTopic(conn, /^LP_DC\/telemetry$/).map(json);
    expect(msgs.length).toBeGreaterThan(0);
    const all = msgs.flat();
    expect(all.find((d) => d.Datapoint === 'LP.MSB.MSB_Summary_Alarm')).toMatchObject({ Value: 1, TelemetryType: 'Electrical', IsIntegrity: 1, Quality: 1 });
    expect(all.find((d) => d.Datapoint === 'LP.PDU_1.PDU_Input__kWh_')).toMatchObject({ Value: 4603563.52, TelemetryType: 'Mechanical' });
    // renames do not change the pinned name
    nf.pointRecord('k1').name = 'Renamed';
    await integ.exporter.loadSnapshot(await integ.exporter.selection());
    expect(integ.exporter.pointList().find((v) => v.uuid === 'k1').externalName).toBe('LP.PDU_1.PDU_Input__kWh_');
    // no inbound routes: nothing is subscribed (read-only)
    expect(conn.subscribed).toEqual([]);
    await integ.stop();
  });
});
