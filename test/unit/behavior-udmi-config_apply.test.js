import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const configApply = require('../../lib/behaviors/config_apply');
const { createManualClock } = require('../../lib/clock');
const { JsonStore } = require('../../lib/engine/store');
const template = require('../../lib/template');

const T0 = 1728400000000;
const ROUTE = { name: 'config', kinds: ['config', 'write'] };

function setup(options = {}, { points = [], store, params = {} } = {}) {
  const clock = createManualClock(T0);
  const events = [];
  const published = [];
  const st = store || new JsonStore({ file: null, clock });
  const api = {
    clock,
    store: st,
    params,
    template,
    integration: { id: 'it', role: 'edge' },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    exporter: { points: () => points },
    publish: async (route, o) => { published.push({ route, device: o.group.device, event: o.event, trigger: o.trigger }); },
    emit: (name, data) => events.push({ name, data }),
    on: () => () => {},
  };
  const b = configApply.create(Object.assign({ routes: ['config'], rateRoutes: ['pointset'] }, options), api);
  return { b, api, clock, events, published, store: st };
}

const ctxFor = (device, msg, extra = {}) => Object.assign({ t: { device }, topic: `/r/R/d/${device}/config`, msg, params: {} }, extra);

async function deliver(b, device, msg, result = { writes: [], errors: [] }, extra = {}) {
  const ctx = ctxFor(device, msg, extra);
  const r = await b.beforeInbound(ROUTE, ctx);
  if (r && r.vars) Object.assign(ctx, r.vars);
  if (!(r && r.drop)) await b.afterInbound(ROUTE, ctx, result);
  return { r, ctx };
}

const CONFIG = {
  version: '1.5.2',
  timestamp: '2024-10-08T15:00:00.000Z',
  system: { min_loglevel: 300 },
  pointset: { sample_rate_sec: 60, sample_limit_sec: 5, points: { sat: {}, sp: { set_value: 20 } } },
};

describe('config_apply: parse and record', () => {
  it('parses a text payload, replaces msg with the object and records last_config', async () => {
    const { b, events } = setup();
    await b.start();
    const { r, ctx } = await deliver(b, 'AHU-1', JSON.stringify(CONFIG));
    expect(r.vars.msg).toEqual(CONFIG);
    expect(ctx.msg.pointset.points.sp.set_value).toBe(20);
    expect(b.functions().udmiLastConfig('AHU-1')).toBe('2024-10-08T15:00:00.000Z');
    expect(b.vars().configs['AHU-1']).toMatchObject({ last_config: '2024-10-08T15:00:00.000Z', min_loglevel: 300, points: ['sat', 'sp'] });
    expect(events.find((e) => e.name === 'config.applied').data).toMatchObject({ device: 'AHU-1', last_config: '2024-10-08T15:00:00.000Z', gateway: false });
  });

  it('accepts an already-decoded object (json codec)', async () => {
    const { b } = setup();
    const { r } = await deliver(b, 'AHU-1', CONFIG);
    expect(r.vars.msg).toBe(CONFIG);
    expect(r.vars.fullDocument).toBeUndefined();
  });

  it('keeps the last good config on a parse error, logs at ERROR and drops the message', async () => {
    const { b, published, events } = setup();
    await deliver(b, 'AHU-1', CONFIG);
    published.length = 0;
    events.length = 0;
    const { r } = await deliver(b, 'AHU-1', '{"timestamp": ');
    expect(r).toEqual({ drop: true });
    expect(b.functions().udmiLastConfig('AHU-1')).toBe('2024-10-08T15:00:00.000Z');
    expect(b.selected('AHU-1', 'sat')).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0].route).toBe('system');
    expect(published[0].event.logentries).toEqual([expect.objectContaining({ category: 'system.config.parse', level: 500 })]);
    expect(events.some((e) => e.name === 'config.applied')).toBe(false);
    expect(b.status().counters.parseErrors).toBe(1);
  });

  it('rejects JSON that is not an object', async () => {
    const { b } = setup();
    const { r } = await deliver(b, 'AHU-1', '[1,2]');
    expect(r).toEqual({ drop: true });
  });

  it('ignores routes that are not config routes', async () => {
    const { b } = setup({ routes: undefined });
    expect(await b.beforeInbound({ name: 'x', kinds: ['data'] }, ctxFor('A', CONFIG))).toBeUndefined();
    const r = await b.beforeInbound({ name: 'cfg', kind: ['config'] }, ctxFor('A', CONFIG));
    expect(r.vars.msg).toBe(CONFIG);
  });

  it('dryRun parses but records nothing and emits nothing', async () => {
    const { b, events, published } = setup();
    const r = await b.beforeInbound(ROUTE, ctxFor('AHU-1', JSON.stringify(CONFIG), { dryRun: true }));
    expect(r.vars.msg).toEqual(CONFIG);
    expect(b.functions().udmiLastConfig('AHU-1')).toBeUndefined();
    expect(events).toHaveLength(0);
    expect(published).toHaveLength(0);
    expect(await b.beforeInbound(ROUTE, ctxFor('AHU-1', 'garbage', { dryRun: true }))).toEqual({ drop: true });
    expect(published).toHaveLength(0);
  });
});

describe('config_apply: logentries', () => {
  it('publishes entries at or above min_loglevel (default NOTICE) to the log route', async () => {
    const { b, published } = setup();
    await deliver(b, 'AHU-1', CONFIG);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ route: 'system', device: 'AHU-1', trigger: 'event' });
    expect(published[0].event.logentries.map((e) => [e.category, e.level])).toEqual([['system.config.apply', 300]]);
    expect(published[0].event.logentries[0].timestamp).toBe('2024-10-08T15:06:40.000Z');
  });

  it('min_loglevel 100 also publishes receive and parse; levels may be names', async () => {
    const { b, published } = setup();
    await deliver(b, 'AHU-1', Object.assign({}, CONFIG, { system: { min_loglevel: 100 } }));
    expect(published[0].event.logentries.map((e) => e.category)).toEqual(['system.config.receive', 'system.config.parse', 'system.config.apply']);
    const two = setup();
    await deliver(two.b, 'AHU-1', Object.assign({}, CONFIG, { system: { min_loglevel: 'ERROR' } }));
    expect(two.published).toHaveLength(0);
  });

  it('route errors add a WARNING apply entry', async () => {
    const { b, published } = setup();
    await deliver(b, 'AHU-1', CONFIG, { writes: [], errors: [{ message: 'unknown write target AHU-1/bogus' }] });
    expect(published[0].event.logentries.map((e) => e.level)).toEqual([400, 300]);
    expect(published[0].event.logentries[0].detail).toMatch(/bogus/);
  });

  it('logRoute: null publishes nothing but still emits config.log', async () => {
    const { b, published, events } = setup({ logRoute: null });
    await deliver(b, 'AHU-1', CONFIG);
    expect(published).toHaveLength(0);
    expect(events.find((e) => e.name === 'config.log').data.logentries).toHaveLength(3);
  });
});

describe('config_apply: rates', () => {
  it('emits config.rates per device for each rate route, with scheduler-native names', async () => {
    const { b, events } = setup({ rateRoutes: ['pointset', 'metadata'] });
    await deliver(b, 'AHU-1', CONFIG);
    const rates = events.filter((e) => e.name === 'config.rates').map((e) => e.data);
    expect(rates).toEqual([
      { reset: false, route: 'pointset', device: 'AHU-1', group: 'AHU-1', sample_rate_sec: 60, sample_limit_sec: 5, full_every: 60, min_interval: 5 },
      { reset: false, route: 'metadata', device: 'AHU-1', group: 'AHU-1', sample_rate_sec: 60, sample_limit_sec: 5, full_every: 60, min_interval: 5 },
    ]);
  });

  it('a config without rates resets the device override', async () => {
    const { b, events } = setup();
    await deliver(b, 'AHU-1', { timestamp: 'x', pointset: { points: {} } });
    expect(events.find((e) => e.name === 'config.rates').data).toEqual({ reset: true, route: 'pointset', device: 'AHU-1', group: 'AHU-1' });
  });

  it("the gateway's config sets the rates of every device and never resets them", async () => {
    const { b, events } = setup({ gateway: '{{ params.device_id }}' }, { params: { device_id: 'GW-1' } });
    await deliver(b, 'GW-1', CONFIG, undefined, { params: { device_id: 'GW-1' } });
    const r = events.filter((e) => e.name === 'config.rates').map((e) => e.data);
    expect(r).toEqual([{ reset: false, route: 'pointset', sample_rate_sec: 60, sample_limit_sec: 5, full_every: 60, min_interval: 5 }]);
    expect(events.find((e) => e.name === 'config.applied').data.gateway).toBe(true);
    events.length = 0;
    await deliver(b, 'GW-1', { timestamp: 'y' }, undefined, { params: { device_id: 'GW-1' } });
    expect(events.filter((e) => e.name === 'config.rates')).toHaveLength(0);
  });

  it('emits defaults from params at start and re-adopts persisted per-device rates', async () => {
    const one = setup({ defaults: { sample_rate_sec: '{{ params.rate }}', sample_limit_sec: 10 } }, { params: { rate: 300 } });
    await one.b.start();
    expect(one.events[0]).toEqual({ name: 'config.rates', data: { reset: false, route: 'pointset', sample_rate_sec: 300, sample_limit_sec: 10, full_every: 300, min_interval: 10 } });
    await deliver(one.b, 'AHU-1', CONFIG);
    await one.b.stop();
    const two = setup({}, { store: one.store });
    await two.b.start();
    expect(two.events.map((e) => e.data)).toEqual([expect.objectContaining({ device: 'AHU-1', sample_rate_sec: 60 })]);
    expect(two.b.functions().udmiLastConfig('AHU-1')).toBe('2024-10-08T15:00:00.000Z');
  });
});

describe('config_apply: point selection and extraneous points', () => {
  const points = [{ uuid: 'u1', device: 'AHU-1', externalName: 'sat' }, { uuid: 'u2', device: 'AHU-1', externalName: 'sp' }, { uuid: 'u3', device: 'AHU-2', externalName: 'bogus' }];

  it('selects exactly the configured points once a config has a pointset', async () => {
    const { b } = setup({}, { points });
    const f = b.functions();
    expect(f.udmiSelected('AHU-1', 'anything')).toBe(true); // no config yet
    await deliver(b, 'AHU-1', { timestamp: 't', pointset: { points: { sat: {} } } });
    expect(f.udmiSelected('AHU-1', 'sat')).toBe(true);
    expect(f.udmiSelected('AHU-1', 'sp')).toBe(false);
    await deliver(b, 'AHU-1', { timestamp: 't2', pointset: {} });
    expect(f.udmiSelected('AHU-1', 'sat')).toBe(false);
    await deliver(b, 'AHU-1', { timestamp: 't3' });
    expect(f.udmiSelected('AHU-1', 'sp')).toBe(true); // no pointset block: everything
  });

  it('selection: false never filters', async () => {
    const { b } = setup({ selection: false }, { points });
    await deliver(b, 'AHU-1', { timestamp: 't', pointset: { points: { sat: {} } } });
    expect(b.functions().udmiSelected('AHU-1', 'sp')).toBe(true);
  });

  it('reports configured points the device does not have as invalid', async () => {
    const { b } = setup({}, { points });
    await deliver(b, 'AHU-1', { timestamp: 't', pointset: { points: { sat: {}, bogus: {} } } });
    const f = b.functions();
    expect(f.udmiExtraneous('AHU-1')).toEqual({ bogus: { status: expect.objectContaining({ category: 'pointset.point.invalid', level: 500, message: 'point bogus is not present on this device' }) } });
    expect(f.udmiPointStatus('AHU-1', 'bogus').status.category).toBe('pointset.point.invalid');
    expect(f.udmiPointStatus('AHU-1', 'sat')).toBeUndefined();
    // a new config replaces the statuses
    await deliver(b, 'AHU-1', { timestamp: 't2', pointset: { points: { sat: {} } } });
    expect(f.udmiExtraneous('AHU-1')).toEqual({});
  });
});

describe('config_apply: state_etag', () => {
  it('records the etag of each published state and accepts a matching config', async () => {
    const { b } = setup();
    b.afterPublish({ name: 'state' }, { group: 'AHU-1', payload: { pointset: { state_etag: 'abcd1234' } } });
    b.afterPublish({ name: 'pointset' }, { group: 'AHU-1', payload: { pointset: { state_etag: 'zzzz' } } });
    expect(b.device('AHU-1').etag).toBe('abcd1234');
    const cfg = { timestamp: 't', pointset: { state_etag: 'abcd1234', points: { sp: { set_value: 20 } } } };
    const { r } = await deliver(b, 'AHU-1', cfg);
    expect(r.vars.msg.pointset.points.sp.set_value).toBe(20);
    expect(r.vars.fullDocument).toBeUndefined();
  });

  it('on a mismatch strips set_value, disables onAbsent relinquish and marks the points invalid', async () => {
    const { b, published } = setup();
    b.afterPublish({ name: 'state' }, { group: 'AHU-1', payload: { pointset: { state_etag: 'aaaa' } } });
    const cfg = { timestamp: 't', pointset: { state_etag: 'bbbb', points: { sp: { set_value: 20 }, sat: {} } } };
    const { r } = await deliver(b, 'AHU-1', cfg);
    expect(r.vars.msg.pointset.points).toEqual({ sp: {}, sat: {} });
    expect(cfg.pointset.points.sp.set_value).toBe(20); // original untouched
    expect(r.vars.config).toBe(cfg);
    expect(r.vars.fullDocument).toBe(false);
    expect(b.functions().udmiPointStatus('AHU-1', 'sp')).toMatchObject({ value_state: 'invalid', status: { message: 'state_etag mismatch (config bbbb, current aaaa)', level: 500 } });
    expect(published[0].event.logentries[0]).toMatchObject({ level: 400, message: 'state_etag mismatch (config bbbb, current aaaa)' });
  });

  it('a custom setValueKey (Electracom `value`) is stripped instead', async () => {
    const { b } = setup({ setValueKey: 'value' });
    b.afterPublish({ name: 'state' }, { group: 'D', payload: { pointset: { state_etag: 'a' } } });
    const { r } = await deliver(b, 'D', { timestamp: 't', pointset: { state_etag: 'b', points: { sp: { value: 1 } } } });
    expect(r.vars.msg.pointset.points.sp).toEqual({});
  });

  it('with no state published yet, any etag is accepted', async () => {
    const { b } = setup();
    const { r } = await deliver(b, 'AHU-1', { timestamp: 't', pointset: { state_etag: 'x', points: { sp: { set_value: 1 } } } });
    expect(r.vars.msg.pointset.points.sp.set_value).toBe(1);
  });
});

describe('config_apply: forgetting devices that are not ours', () => {
  const ours = [{ uuid: 'u1', device: 'AHU-1', externalName: 'sat' }];

  it('after a selection, forgets persisted devices the integration does not export (M1)', async () => {
    // state written before knownDevicesOnly: config from strangers on a public broker
    const one = setup();
    for (const d of ['AHU-1', 'haier_tundra_1', 'klimatyzator']) await deliver(one.b, d, CONFIG);
    await one.b.stop();
    const two = setup({}, { store: one.store, points: ours });
    await two.b.start();
    await two.b.refreshGroups();
    expect(Object.keys(two.b.vars().configs)).toEqual(['AHU-1']);
    expect(two.b.functions().udmiLastConfig('AHU-1')).toBe('2024-10-08T15:00:00.000Z');
    expect(two.b.status().counters.pruned).toBe(2);
    expect(Object.keys((await two.store.get('config_apply')).devices)).toEqual(['AHU-1']);
  });

  it('keeps the gateway, which is never an exported device', async () => {
    const { b } = setup({ gateway: '{{ params.device_id }}' }, { points: ours, params: { device_id: 'GW-1' } });
    await deliver(b, 'GW-1', CONFIG, undefined, { params: { device_id: 'GW-1' } });
    await deliver(b, 'AHU-9', CONFIG);
    await b.refreshGroups();
    expect(Object.keys(b.vars().configs)).toEqual(['GW-1']);
  });

  it('does nothing while the selection has no points (NF not reachable yet)', async () => {
    const { b } = setup();
    await deliver(b, 'AHU-1', CONFIG);
    await b.refreshGroups();
    expect(Object.keys(b.vars().configs)).toEqual(['AHU-1']);
  });

  it('prune: false keeps every device', async () => {
    const { b } = setup({ prune: false }, { points: ours });
    await deliver(b, 'AHU-9', CONFIG);
    await b.refreshGroups();
    expect(Object.keys(b.vars().configs)).toEqual(['AHU-9']);
  });

  it('maxDevices drops the devices not exported that sent config longest ago, never ours', async () => {
    const { b, clock } = setup({ maxDevices: 2, prune: false }, { points: ours });
    for (const d of ['AHU-1', 'x1', 'x2', 'x3']) {
      await deliver(b, d, CONFIG);
      clock.advance(1000);
    }
    expect(Object.keys(b.vars().configs).sort()).toEqual(['AHU-1', 'x3']);
  });
});

describe('config_apply: module', () => {
  it('declares roles and an optionsSchema', () => {
    expect(configApply.roles).toEqual(['edge']);
    expect(configApply.optionsSchema.properties.rateRoutes).toBeTruthy();
    expect(configApply.LEVELS.NOTICE).toBe(300);
  });
});
