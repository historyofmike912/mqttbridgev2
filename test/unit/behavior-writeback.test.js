import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const writeback = require('../../lib/behaviors/writeback');
const fakeMod = require('../../lib/nf/fake');
const { createManualClock } = require('../../lib/clock');

const T0 = Date.parse('2026-10-08T00:00:00Z');
const MIN = 60000;
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function memStore(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { m, async get(k) { return m.get(k); }, async set(k, v) { m.set(k, JSON.parse(JSON.stringify(v))); }, async del(k) { m.delete(k); }, keys: (p) => [...m.keys()].filter((k) => k.startsWith(p)) };
}

function setup({ policy, options = {}, integration = {}, protocol = {}, store, clock, nf, fakeOpts } = {}) {
  clock = clock || createManualClock(T0);
  nf = nf || fakeMod.create({ clock, ...(fakeOpts || {}) });
  if (!nf.getPoint('sp')) {
    nf.addPoints([
      { uuid: 'sp', name: 'SAT SP', layer: 'hpl:bacnet:1', value: 18, writable: true },
      { uuid: 'fan', name: 'Fan Cmd', layer: 'hpl:bacnet:1', value: false, writable: true },
      { uuid: 'sat', name: 'SAT', layer: 'hpl:bacnet:1', value: 13, writable: false },
    ]);
  }
  const events = [];
  const listeners = new Map();
  const api = {
    integration: { id: 'int', name: 'Int', role: 'edge', ...integration },
    params: { site: 'hv' },
    protocol,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    clock,
    store: store || memStore(),
    nf,
    emit(name, data) { events.push({ name, data }); for (const f of listeners.get(name) || []) f(data); },
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); return () => {}; },
  };
  const wb = writeback.create({ writePolicy: policy, ...options }, api);
  return { wb, nf, clock, api, events };
}

function view(nf, uuid, device = 'AHU-1', extra = {}) {
  const v = nf.getPoint(uuid);
  return Object.assign(v, { device, externalName: uuid, map: {}, asset: {} }, extra);
}
function w(nf, uuid, value, extra = {}) {
  const { device = 'AHU-1', map, ...rest } = extra;
  return { point: view(nf, uuid, device, map ? { map } : {}), uuid, target: uuid, device, value, relinquish: value === null, ...rest };
}

describe('writeback: basics', () => {
  it('starts a device context once, writes at the policy priority and reports applied', async () => {
    const { wb, nf, events } = setup({ policy: { priority: 12 } });
    await wb.start();
    const r = await wb.onWrites([w(nf, 'sp', 21), w(nf, 'fan', true)], {});
    expect(r.handled).toBe(true);
    expect(r.results.map((x) => x.value_state)).toEqual(['applied', 'applied']);
    expect(nf.calls.start).toEqual([{ name: 'mqtt:int:AHU-1', durationMs: null }]);
    expect(nf.effective('sp')).toMatchObject({ priority: 12, value: 21 });
    expect(nf.getPoint('fan').value).toBe(true);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
    expect(events.filter((e) => e.name === 'writeback.state').map((e) => e.data.value_state)).toEqual(['updating', 'updating', 'applied', 'applied']);
    await wb.onWrites([w(nf, 'sp', 22, { device: 'AHU-1' })], {});
    expect(nf.calls.start).toHaveLength(1);
  });

  it('keeps a "lifetime: none" context alive past the 24 h service cap', async () => {
    const { wb, nf, clock } = setup();
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    clock.advance(23.5 * 3600000);
    await settle();
    expect(nf.calls.extend.length).toBeGreaterThanOrEqual(1);
    clock.advance(30 * 3600000);
    await settle();
    expect(nf.getPoint('sp').value).toBe(21);
    expect(nf.activeCommands()).toHaveLength(1);
  });

  it('dedupes unchanged values (retained redelivery), but not after an override', async () => {
    const { wb, nf } = setup();
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    const r = await wb.onWrites([w(nf, 'sp', 21)], {});
    expect(r.results[0]).toMatchObject({ deduped: true, value_state: 'applied' });
    expect(nf.calls.write).toHaveLength(1);
    await wb.onWrites([w(nf, 'sp', 22)], {});
    expect(nf.calls.write).toHaveLength(2);
  });

  it('dedupe survives a restart through the store', async () => {
    const store = memStore();
    const clock = createManualClock(T0);
    const a = setup({ store, clock });
    await a.wb.start();
    await a.wb.onWrites([w(a.nf, 'sp', 21)], {});
    await a.wb.stop();
    const b = setup({ store, clock, nf: a.nf });
    await b.wb.start();
    const r = await b.wb.onWrites([w(a.nf, 'sp', 21)], {});
    expect(r.results[0].deduped).toBe(true);
    expect(a.nf.calls.write).toHaveLength(1);
    expect(b.wb.held()).toHaveLength(1);
  });

  it('point and integration contexts', async () => {
    const p = setup({ policy: { context: 'point' } });
    await p.wb.onWrites([w(p.nf, 'sp', 21), w(p.nf, 'fan', true)], {});
    expect(p.nf.calls.start.map((c) => c.name)).toEqual(['mqtt:int:sp', 'mqtt:int:fan']);
    const i = setup({ policy: { context: 'integration' } });
    await i.wb.onWrites([w(i.nf, 'sp', 21), w(i.nf, 'fan', true, { device: 'AHU-2' })], {});
    expect(i.nf.calls.start.map((c) => c.name)).toEqual(['mqtt:int']);
    const n = setup({ policy: { contextName: 'bms:{{ params.site }}:{{ group.device }}' } });
    await n.wb.onWrites([w(n.nf, 'sp', 21)], {});
    expect(n.nf.calls.start[0].name).toBe('bms:hv:AHU-1');
  });

  it('message contexts get a fresh command per inbound message', async () => {
    const { wb, nf } = setup({ policy: { context: 'message', lifetime: '10m' } });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await wb.onWrites([w(nf, 'sp', 22)], {});
    const names = nf.calls.start.map((c) => c.name);
    expect(names).toHaveLength(2);
    expect(names[0]).not.toBe(names[1]);
  });

  it('per-point map.writePolicy overrides the integration policy', async () => {
    const { wb, nf } = setup({ policy: { priority: 10 } });
    await wb.onWrites([w(nf, 'sp', 21, { map: { writePolicy: { priority: 5 } } }), w(nf, 'fan', true)], {});
    expect(nf.effective('sp').priority).toBe(5);
    expect(nf.effective('fan').priority).toBe(10);
  });

  it('policy layering: protocol < behavior options < integration', async () => {
    const { wb, nf } = setup({ protocol: { writePolicy: { priority: 3, context: 'point' } }, policy: { priority: 4 }, integration: { writePolicy: { priority: 7 } } });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    expect(nf.effective('sp').priority).toBe(7);
    expect(nf.calls.start[0].name).toBe('mqtt:int:sp');
  });

  it('restarts a context that was cancelled behind our back', async () => {
    const { wb, nf } = setup({ options: { observeOverrides: false } });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await nf.commands.cancel(nf.activeCommands()[0].id);
    const r = await wb.onWrites([w(nf, 'sp', 23)], {});
    expect(r.results[0].value_state).toBe('applied');
    expect(nf.getPoint('sp').value).toBe(23);
    expect(nf.calls.start).toHaveLength(2);
  });
});

describe('writeback: refusals', () => {
  it('readOnly integrations refuse everything without touching NF', async () => {
    const { wb, nf } = setup({ integration: { readOnly: true } });
    const r = await wb.onWrites([w(nf, 'sp', 21)], {});
    expect(r.results[0]).toMatchObject({ value_state: 'invalid', message: 'integration is read-only' });
    expect(r.errors).toHaveLength(1);
    expect(nf.calls.start || []).toHaveLength(0);
  });

  it('allow expression and non-writable points', async () => {
    const { wb, nf } = setup({ policy: { allow: '{{ p.map.writable = true }}' } });
    const r = await wb.onWrites([w(nf, 'sp', 21, { map: { writable: true } }), w(nf, 'fan', true)], {});
    expect(r.results.map((x) => x.value_state)).toEqual(['applied', 'invalid']);
    const d = setup();
    const r2 = await d.wb.onWrites([w(d.nf, 'sat', 1)], {});
    expect(r2.results[0]).toMatchObject({ value_state: 'invalid', message: 'point is not writable' });
    expect(d.wb.vars().writeback.status('AHU-1', 'sat')).toMatchObject({ category: 'pointset.point.invalid', level: 500 });
  });

  it('unknown targets from the router are reported invalid', async () => {
    const { wb } = setup();
    await wb.afterInbound({ name: 'config' }, { t: { device: 'AHU-1' } }, { writes: [], errors: [{ route: 'config', message: 'unknown write target AHU-1/nope', target: 'nope' }] });
    expect(wb.vars().writeback.value_state('AHU-1', 'nope')).toBe('invalid');
  });

  it('kill switch: policy enabled=false refuses; runtime disable releases held writes', async () => {
    const off = setup({ policy: { enabled: false } });
    expect((await off.wb.onWrites([w(off.nf, 'sp', 21)], {})).results[0].value_state).toBe('invalid');

    const { wb, nf, api } = setup();
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    expect(nf.getPoint('sp').value).toBe(21);
    api.emit('writeback.disable', {});
    await settle();
    expect(nf.getPoint('sp').value).toBe(18); // broker override released
    const r = await wb.onWrites([w(nf, 'sp', 22)], {});
    expect(r.results[0]).toMatchObject({ value_state: 'invalid', message: 'writes are disabled (kill switch)' });
    api.emit('writeback.enable', { enabled: true });
    expect((await wb.onWrites([w(nf, 'sp', 22)], {})).results[0].value_state).toBe('applied');
  });

  it('kill switch can be a template over params', async () => {
    const { wb, nf, api } = setup({ policy: { enabled: '{{ params.writes_on }}' } });
    api.params.writes_on = false;
    expect((await wb.onWrites([w(nf, 'sp', 21)], {})).results[0].value_state).toBe('invalid');
    api.params.writes_on = true;
    expect((await wb.onWrites([w(nf, 'sp', 21)], {})).results[0].value_state).toBe('applied');
  });
});

describe('writeback: relinquish', () => {
  it('onNull clears our slot and the point reverts', async () => {
    const { wb, nf } = setup();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    const r = await wb.onWrites([w(nf, 'sp', null)], {});
    expect(r.results[0]).toMatchObject({ relinquished: true });
    expect(nf.getPoint('sp').value).toBe(18);
    expect(nf.calls.clear[0].clears).toEqual([{ uuid: 'sp', layer: 'hpl:bacnet:1', priority: 10 }]);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe(undefined);
    expect(wb.held()).toEqual([]);
  });

  it('relinquish: never ignores nulls', async () => {
    const { wb, nf } = setup({ policy: { relinquish: 'never' } });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    const r = await wb.onWrites([w(nf, 'sp', null)], {});
    expect(r.results[0].skipped).toBeTruthy();
    expect(nf.getPoint('sp').value).toBe(21);
  });

  it('onAbsent relinquishes points missing from a full desired-state document', async () => {
    const { wb, nf } = setup({ policy: { relinquish: ['onNull', 'onAbsent'] }, options: { fullDocument: ['config'] } });
    const route = { name: 'config' };
    const ctx = { t: { device: 'AHU-1' } };
    const m1 = [w(nf, 'sp', 21), w(nf, 'fan', true)];
    await wb.onWrites(m1, ctx);
    await wb.afterInbound(route, ctx, { writes: m1, errors: [] });
    const m2 = [w(nf, 'sp', 21)];
    await wb.onWrites(m2, ctx);
    await wb.afterInbound(route, ctx, { writes: m2, errors: [] });
    expect(nf.getPoint('fan').value).toBe(false);
    expect(nf.getPoint('sp').value).toBe(21);
    // a document with no writes at all releases everything for that device
    await wb.afterInbound(route, ctx, { writes: [], errors: [] });
    expect(nf.getPoint('sp').value).toBe(18);
    // other devices are untouched; non-full-document routes never relinquish on absence
    const m3 = [w(nf, 'fan', true, { device: 'AHU-2' })];
    await wb.onWrites(m3, { t: { device: 'AHU-2' } });
    await wb.afterInbound(route, { t: { device: 'AHU-1' } }, { writes: [], errors: [] });
    await wb.afterInbound({ name: 'other' }, { t: { device: 'AHU-2' } }, { writes: [], errors: [] });
    expect(nf.getPoint('fan').value).toBe(true);
  });

  it('onAbsent is off unless the policy lists it', async () => {
    const { wb, nf } = setup({ options: { fullDocument: true } });
    const ctx = { t: { device: 'AHU-1' } };
    await wb.onWrites([w(nf, 'sp', 21)], ctx);
    await wb.afterInbound({ name: 'config' }, ctx, { writes: [], errors: [] });
    expect(nf.getPoint('sp').value).toBe(21);
  });
});

describe('writeback: Electracom scenarios', () => {
  const electracom = { lifetime: '30m', extendOnWrite: true, onLocalOverride: 'yield', relinquish: 'onNull', priority: 10 };

  it('broker write is relinquished after the TTL', async () => {
    const { wb, nf, clock, events } = setup({ policy: electracom });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    expect(nf.calls.start[0]).toMatchObject({ name: 'mqtt:int:AHU-1', expiresAt: T0 + 30 * MIN });
    clock.advance(29 * MIN);
    await settle();
    expect(nf.getPoint('sp').value).toBe(21);
    clock.advance(2 * MIN);
    await settle();
    expect(nf.getPoint('sp').value).toBe(18);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe(undefined);
    expect(wb.audit().some((a) => a.action === 'expired' && a.uuid === 'sp')).toBe(true);
    expect(events.at(-1)).toMatchObject({ name: 'writeback.state', data: { point: 'sp', value_state: null } });
    // a later broker write starts a new context
    expect((await wb.onWrites([w(nf, 'sp', 21)], {})).results[0].value_state).toBe('applied');
    expect(nf.calls.start).toHaveLength(2);
  });

  it('each broker write extends the TTL', async () => {
    const { wb, nf, clock } = setup({ policy: electracom });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    clock.advance(20 * MIN);
    await wb.onWrites([w(nf, 'sp', 22)], {});
    expect(nf.calls.extend.at(-1).expiresAt).toBe(T0 + 50 * MIN);
    clock.advance(25 * MIN);
    await settle();
    expect(nf.getPoint('sp').value).toBe(22);
    clock.advance(6 * MIN);
    await settle();
    expect(nf.getPoint('sp').value).toBe(18);
  });

  it('extendOnWrite: false keeps the original expiry', async () => {
    const { wb, nf, clock } = setup({ policy: { ...electracom, extendOnWrite: false } });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    clock.advance(20 * MIN);
    await wb.onWrites([w(nf, 'sp', 22)], {});
    clock.advance(11 * MIN);
    await settle();
    expect(nf.getPoint('sp').value).toBe(18);
  });

  it('a local BMS write releases the broker override (yield)', async () => {
    const { wb, nf, events } = setup({ policy: electracom });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    const ext = nf.externalWrite('sp', 19, { priority: 8, name: 'bms-operator' });
    await settle();
    expect(nf.priorityArray('sp')).toEqual({ 8: { commandId: ext.commandId, value: 19 } });
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('overridden');
    expect(wb.vars().writeback.status('AHU-1', 'sp').message).toMatch(/released/);
    expect(wb.held()).toEqual([]);
    expect(events.some((e) => e.name === 'writeback.state' && e.data.value_state === 'overridden')).toBe(true);
    // the operator walks away; nothing of ours comes back
    nf.externalRelease(ext.commandId);
    expect(nf.getPoint('sp').value).toBe(18);
    // the next broker write is applied again (not deduped)
    const r = await wb.onWrites([w(nf, 'sp', 21)], {});
    expect(r.results[0].value_state).toBe('applied');
    expect(nf.getPoint('sp').value).toBe(21);
  });

  it('a lower-priority local write does not count as an override', async () => {
    const { wb, nf } = setup({ policy: electracom });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    nf.externalWrite('sp', 19, { priority: 14 });
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
    expect(nf.getPoint('sp').value).toBe(21);
  });

  it('kill switch stops broker writes and releases them', async () => {
    const { wb, nf } = setup({ policy: electracom });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21), w(nf, 'fan', true)], {});
    await wb.setEnabled(false);
    expect(nf.getPoint('sp').value).toBe(18);
    expect(nf.getPoint('fan').value).toBe(false);
    expect(nf.activeCommands()).toHaveLength(0);
    expect((await wb.onWrites([w(nf, 'sp', 21)], {})).results[0].value_state).toBe('invalid');
  });
});

describe('writeback: overrides made outside NF (overrideDetect: value)', () => {
  const electracom = { lifetime: '30m', onLocalOverride: 'yield', relinquish: 'onNull', priority: 10, overrideDetect: ['command', 'value'], overrideAfter: '60s' };
  const SEC = 1000;
  // advance in poll-sized steps so every timer fires and its async work settles
  const run = async (clock, ms, step = 15 * SEC) => { for (let t = 0; t < ms; t += step) { clock.advance(Math.min(step, ms - t)); await settle(12); } };

  it('a value changed at the BMS front end releases the broker write after overrideAfter', async () => {
    const { wb, nf, clock, events } = setup({ policy: electracom });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await run(clock, 15 * SEC); // first check sees our value: armed
    nf.emitUpdate('sp', 19); // an operator writes on the controller; NF only sees the new value
    await run(clock, 45 * SEC);
    expect(wb.held()).toHaveLength(1); // not yet: the value must stay different for 60 s
    await run(clock, 30 * SEC);
    expect(wb.held()).toEqual([]);
    expect(nf.calls.clear.length).toBeGreaterThanOrEqual(1);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('overridden');
    expect(wb.vars().writeback.status('AHU-1', 'sp').message).toMatch(/outside NF.*released/);
    expect(wb.audit().find((a) => a.action === 'local_override')).toMatchObject({ source: 'value', value: 19, mode: 'yield' });
    expect(events.some((e) => e.name === 'writeback.state' && e.data.value_state === 'overridden')).toBe(true);
    // the next broker write is applied again
    expect((await wb.onWrites([w(nf, 'sp', 22)], {})).results[0].value_state).toBe('applied');
  });

  it('a short blip shorter than overrideAfter is not an override', async () => {
    const { wb, nf, clock } = setup({ policy: electracom });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await run(clock, 15 * SEC);
    nf.emitUpdate('sp', 19);
    await run(clock, 30 * SEC);
    nf.emitUpdate('sp', 21);
    await run(clock, 120 * SEC);
    expect(wb.held()).toHaveLength(1);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
  });

  it('a write whose value never showed up is not treated as an override', async () => {
    const { wb, nf, clock } = setup({ policy: { ...electracom, confirm: 'none' }, fakeOpts: { echoWrites: false } });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await run(clock, 5 * 60 * SEC);
    expect(wb.held()).toHaveLength(1);
    expect(wb.audit().some((a) => a.action === 'local_override')).toBe(false);
  });

  it('overrideTolerance absorbs device rounding', async () => {
    const { wb, nf, clock } = setup({ policy: { ...electracom, overrideTolerance: 0.1 } });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await run(clock, 15 * SEC);
    nf.emitUpdate('sp', 21.05);
    await run(clock, 120 * SEC);
    expect(wb.held()).toHaveLength(1);
    nf.emitUpdate('sp', 23);
    await run(clock, 90 * SEC);
    expect(wb.held()).toEqual([]);
  });

  it('hold marks the point overridden and applied again when the value comes back', async () => {
    const { wb, nf, clock } = setup({ policy: { ...electracom, onLocalOverride: 'hold' } });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await run(clock, 15 * SEC);
    nf.emitUpdate('sp', 19);
    await run(clock, 90 * SEC);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('overridden');
    expect(wb.held()).toHaveLength(1);
    nf.emitUpdate('sp', 21);
    await run(clock, 15 * SEC);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
    expect(wb.audit().some((a) => a.action === 'override_ended' && a.source === 'value')).toBe(true);
  });

  it('without overrideDetect: value, value changes are ignored (default)', async () => {
    const { wb, nf, clock } = setup({ policy: { lifetime: '30m', onLocalOverride: 'yield', priority: 10 } });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await run(clock, 15 * SEC);
    nf.emitUpdate('sp', 19);
    await run(clock, 5 * 60 * SEC);
    expect(wb.held()).toHaveLength(1);
    expect(nf.calls.latest || []).toHaveLength(0);
  });

  it('overrideDetect: value alone ignores other NF commands', async () => {
    const { wb, nf } = setup({ policy: { ...electracom, overrideDetect: 'value' } });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    nf.externalWrite('sp', 19, { priority: 8 });
    await settle();
    expect(wb.held()).toHaveLength(1);
  });
});

describe('writeback: UDMI set_value_expiry', () => {
  const udmi = { lifetime: '{{ msg.pointset.set_value_expiry }}', onLocalOverride: 'hold', relinquish: ['onNull', 'onAbsent'] };

  it('uses the ISO expiry as the command expiry and reverts at that time', async () => {
    const { wb, nf, clock } = setup({ policy: udmi });
    const exp = new Date(T0 + 10 * MIN).toISOString();
    await wb.onWrites([w(nf, 'sp', 21)], { msg: { pointset: { set_value_expiry: exp } } });
    expect(nf.calls.start[0].expiresAt).toBe(T0 + 10 * MIN);
    clock.advance(10 * MIN + 1);
    await settle();
    expect(nf.getPoint('sp').value).toBe(18);
  });

  it('a new config moves the timer (later or earlier)', async () => {
    const { wb, nf, clock } = setup({ policy: udmi });
    await wb.onWrites([w(nf, 'sp', 21)], { msg: { pointset: { set_value_expiry: new Date(T0 + 10 * MIN).toISOString() } } });
    clock.advance(5 * MIN);
    await wb.onWrites([w(nf, 'sp', 21)], { msg: { pointset: { set_value_expiry: new Date(T0 + 7 * MIN).toISOString() } } });
    expect(nf.calls.extend.at(-1).expiresAt).toBe(T0 + 7 * MIN);
    clock.advance(2 * MIN + 1);
    await settle();
    expect(nf.getPoint('sp').value).toBe(18);
  });

  it('an expiry in the past is invalid; no expiry means no lifetime', async () => {
    const { wb, nf } = setup({ policy: udmi });
    const r = await wb.onWrites([w(nf, 'sp', 21)], { msg: { pointset: { set_value_expiry: new Date(T0 - 1000).toISOString() } } });
    expect(r.results[0]).toMatchObject({ value_state: 'invalid' });
    const r2 = await wb.onWrites([w(nf, 'sp', 21)], { msg: { pointset: {} } });
    expect(r2.results[0].value_state).toBe('applied');
    expect(nf.calls.start.at(-1).durationMs).toBe(null);
  });

  it('a numeric expression lifetime is milliseconds; a literal number is seconds', async () => {
    const a = setup({ policy: { lifetime: '{{ 60000 }}' } });
    await a.wb.onWrites([w(a.nf, 'sp', 21)], {});
    expect(a.nf.calls.start[0].expiresAt).toBe(T0 + 60000);
    const b = setup({ policy: { lifetime: 90 } });
    await b.wb.onWrites([w(b.nf, 'sp', 21)], {});
    expect(b.nf.calls.start[0].expiresAt).toBe(T0 + 90000);
  });

  it('hold: overridden while a higher priority holds the point, applied again when it leaves', async () => {
    const { wb, nf } = setup({ policy: udmi });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], { msg: { pointset: {} } });
    const ext = nf.externalWrite('sp', 19, { priority: 8 });
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('overridden');
    expect(wb.vars().writeback.status('AHU-1', 'sp')).toMatchObject({ category: 'pointset.point.overridden' });
    expect(nf.priorityArray('sp')[10]).toBeTruthy(); // we kept our slot
    nf.externalRelease(ext.commandId);
    await settle();
    expect(nf.getPoint('sp').value).toBe(21);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
  });

  it('etag changes with the device value states; vars, functions and per-device maps agree', async () => {
    const { wb, nf } = setup({ policy: udmi });
    const e0 = wb.vars().writeback.etag('AHU-1');
    await wb.onWrites([w(nf, 'sp', 21)], { msg: { pointset: {} } });
    const v = wb.vars().writeback;
    expect(v.etag('AHU-1')).not.toBe(e0);
    expect(v.points['AHU-1'].sp.value_state).toBe('applied');
    expect(v.etags['AHU-1']).toBe(v.etag('AHU-1'));
    expect(wb.functions().wbValueState('AHU-1', 'sp')).toBe('applied');
    expect(wb.functions().wbEtag('AHU-1')).toBe(v.etag('AHU-1'));
  });
});

describe('writeback: conflicts, reassert, errors and confirmation', () => {
  it('onConflict: yield refuses an occupied slot but re-writes our own', async () => {
    const { wb, nf } = setup({ policy: { onConflict: 'yield', onLocalOverride: 'hold' } });
    nf.externalWrite('fan', true, { priority: 10 });
    const r = await wb.onWrites([w(nf, 'sp', 21), w(nf, 'fan', false)], {});
    expect(r.results.map((x) => x.value_state)).toEqual(['applied', 'overridden']);
    expect(wb.vars().writeback.status('AHU-1', 'fan').message).toMatch(/Exclusivity/);
    const r2 = await wb.onWrites([w(nf, 'sp', 23)], {});
    expect(r2.results[0].value_state).toBe('applied');
    expect(nf.getPoint('sp').value).toBe(23);
  });

  it('reassert rewrites after reassertAfter', async () => {
    const { wb, nf, clock } = setup({ policy: { onLocalOverride: 'reassert', reassertAfter: '30s' } });
    await wb.start();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    const ext = nf.externalWrite('sp', 19, { priority: 10 }); // same slot: takes it over
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('overridden');
    clock.advance(29000);
    await settle();
    expect(nf.calls.write).toHaveLength(1);
    clock.advance(1000);
    await settle();
    expect(nf.calls.write).toHaveLength(2);
    expect(nf.effective('sp').value).toBe(21);
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
    expect(ext.commandId).toBeTruthy();
  });

  it('device errors inside the command surface as failure (pending backoff)', async () => {
    const { wb, nf } = setup();
    nf.setWriteError('sp', 'unknown object');
    const r = await wb.onWrites([w(nf, 'sp', 21), w(nf, 'fan', true)], {});
    expect(r.results.find((x) => x.uuid === 'sp')).toMatchObject({ value_state: 'failure', message: 'write not delivered, NF retrying (attempt 1): unknown object' });
    expect(r.results.find((x) => x.uuid === 'fan').value_state).toBe('applied');
    expect(wb.vars().writeback.status('AHU-1', 'sp')).toMatchObject({ category: 'pointset.point.failure' });
  });

  it('point_error_window confirmation reads point errors after the window', async () => {
    const { wb, nf, clock } = setup({ policy: { confirm: 'point_error_window:6s' } });
    nf.setWriteError('sp', 'write timeout');
    const r = await wb.onWrites([w(nf, 'sp', 21), w(nf, 'fan', true)], {});
    expect(r.results.map((x) => x.value_state)).toEqual(['updating', 'updating']);
    clock.advance(6000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('failure');
    expect(wb.vars().writeback.value_state('AHU-1', 'fan')).toBe('applied');
  });

  it('point_error_window does not call a write applied while NF has not delivered it', async () => {
    // Meridian, 2026-10-26: the device error reached the point ~30 s after the write, so the
    // 6 s window saw no error and reported "applied" while the write was still pending.
    const { wb, nf, clock } = setup({ policy: { confirm: 'point_error_window:6s' }, options: { pendingRecheckMs: 15000 } });
    nf.setWriteDelay('sp');
    await wb.onWrites([w(nf, 'sp', 21), w(nf, 'fan', true)], {});
    clock.advance(6000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('updating');
    expect(wb.vars().writeback.value_state('AHU-1', 'fan')).toBe('applied');
    expect(wb.status().audit.find((a) => a.uuid === 'sp' && a.action === 'write')).toMatchObject({ result: 'updating', message: 'write still pending delivery' });

    // later attempts fail at the device: failure, while NF keeps retrying
    nf.setWriteError('sp', 'unknown object');
    nf.retryPending();
    clock.advance(15000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('failure');
    expect(wb.vars().writeback.status('AHU-1', 'sp').message).toBe('write not delivered, NF retrying (attempt 1): unknown object');

    // a retry that gets through: applied
    nf.setWriteDelay('sp', false);
    nf.setWriteError('sp', null);
    expect(nf.effective('sp')).toMatchObject({ value: 21 });
    clock.advance(15000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
    expect(wb.status().audit.filter((a) => a.action === 'delivery').map((a) => a.result)).toEqual(['failure', 'applied']);
  });

  it('command_reply: a write still scheduled after the window stays updating until NF delivers it', async () => {
    const { wb, nf, clock } = setup({ options: { pendingWindowMs: 1000, pendingRecheckMs: 5000 } });
    nf.setWriteDelay('sp');
    await wb.onWrites([w(nf, 'sp', 21)], {});
    clock.advance(1000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('updating');
    clock.advance(5000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('updating');
    nf.setWriteDelay('sp', false);
    clock.advance(5000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
  });

  it('a pending write whose command ends before delivery becomes failure, and a newer write stops the old check', async () => {
    // observeOverrides: false, so the behavior does not hear the command end and only the check sees it
    const { wb, nf, clock } = setup({ options: { pendingWindowMs: 0, pendingRecheckMs: 5000, observeOverrides: false } });
    nf.setWriteDelay('sp');
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('updating');
    // a failed lookup decides nothing
    nf.failNext('get', new Error('tunnel down'));
    clock.advance(5000);
    await settle();
    expect(wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('updating');
    nf.externalRelease(nf.activeCommands()[0].id);
    clock.advance(5000);
    await settle();
    expect(wb.vars().writeback.status('AHU-1', 'sp')).toMatchObject({ category: 'pointset.point.failure', message: 'the command ended before NF delivered the write' });

    const b = setup({ options: { pendingWindowMs: 0, pendingRecheckMs: 5000 } });
    b.nf.setWriteDelay('sp');
    await b.wb.onWrites([w(b.nf, 'sp', 21)], {});
    await settle();
    b.nf.setWriteDelay('sp', false);
    await b.wb.onWrites([w(b.nf, 'sp', 22)], {});
    await settle();
    expect(b.wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('applied');
    b.clock.advance(20000);
    await settle();
    expect(b.wb.status().audit.filter((a) => a.action === 'delivery')).toEqual([]);
  });

  it('a failed write says what NF could not do and what the device reported', async () => {
    // what Meridian showed: NF's generic step error, the BACnet error only on the point
    const { wb, nf, clock } = setup({ policy: { confirm: 'point_error_window:6s' } });
    nf.setWriteError('sp', 'rpc error: code = Internal desc = Error reading writeback value');
    await wb.onWrites([w(nf, 'sp', 21)], {});
    nf.emitError('sp', 'error_class:ERROR_CLASS_OBJECT error_code:ERROR_CODE_UNKNOWN_OBJECT');
    clock.advance(6000);
    await settle();
    expect(wb.vars().writeback.status('AHU-1', 'sp').message).toBe(
      'write not delivered, NF retrying (attempt 1): NF could not read the point\'s current value before writing (it keeps it to restore when the command ends) ("Error reading writeback value"); '
      + 'device reports: unknown object (the device has no such object) [BACnet ERROR_CODE_UNKNOWN_OBJECT]',
    );
  });

  it('a refused write is audited with its value_state', async () => {
    const { wb, nf } = setup({ policy: { allow: false } });
    const r = await wb.onWrites([w(nf, 'sp', 21)], {});
    expect(r.results[0].value_state).toBe('invalid');
    expect(wb.status().audit.find((a) => a.action === 'refused')).toMatchObject({ result: 'invalid', device: 'AHU-1', point: 'sp', value: 21 });
    expect(nf.calls.write || []).toHaveLength(0);
  });

  it('echo confirmation waits for the value to come back', async () => {
    const ok = setup({ policy: { confirm: 'echo:10s' }, options: { awaitConfirm: true } });
    const r = await ok.wb.onWrites([w(ok.nf, 'sp', 21)], {});
    expect(r.results[0].value_state).toBe('applied');

    const clock = createManualClock(T0);
    const silent = setup({ clock, policy: { confirm: 'echo:10s' }, fakeOpts: { echoWrites: false } });
    await silent.wb.onWrites([w(silent.nf, 'sp', 21)], {});
    expect(silent.wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('updating');
    clock.advance(10000);
    await settle();
    expect(silent.wb.vars().writeback.value_state('AHU-1', 'sp')).toBe('failure');
  });

  it('onError: cancel ends the context on a reply error', async () => {
    const { wb, nf } = setup({ policy: { onError: 'cancel' } });
    const missing = { point: { uuid: 'ghost', layer: 'hpl:bacnet:1', writable: true, device: 'AHU-1', map: {} }, uuid: 'ghost', target: 'ghost', device: 'AHU-1', value: 1 };
    const r = await wb.onWrites([w(nf, 'sp', 21), missing], {});
    expect(r.results.find((x) => x.uuid === 'ghost').value_state).toBe('failure');
    expect(nf.activeCommands()).toHaveLength(0);
    expect(nf.getPoint('sp').value).toBe(18);
  });
});

describe('writeback: connection loss', () => {
  it('onDisconnect: release cancels contexts', async () => {
    const { wb, nf } = setup({ policy: { onDisconnect: 'release' } });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await wb.onDisconnect('network');
    expect(nf.getPoint('sp').value).toBe(18);
  });

  it('onDisconnect: release_after waits, and a reconnect in time keeps the writes', async () => {
    const { wb, nf, clock } = setup({ policy: { onDisconnect: 'release_after:5m' } });
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await wb.onDisconnect('network');
    clock.advance(4 * MIN);
    await wb.onConnect();
    clock.advance(10 * MIN);
    await settle();
    expect(nf.getPoint('sp').value).toBe(21);
    await wb.onDisconnect('network');
    clock.advance(5 * MIN);
    await settle();
    expect(nf.getPoint('sp').value).toBe(18);
  });

  it('onDisconnect: keep does nothing', async () => {
    const { wb, nf, clock } = setup();
    await wb.onWrites([w(nf, 'sp', 21)], {});
    await wb.onDisconnect('network');
    clock.advance(60 * MIN);
    expect(nf.getPoint('sp').value).toBe(21);
  });
});

describe('writeback: status', () => {
  it('reports contexts, counters and an audit ring', async () => {
    const { wb, nf } = setup({ options: { auditSize: 3 } });
    for (let i = 0; i < 5; i++) await wb.onWrites([w(nf, 'sp', 20 + i)], {});
    const s = wb.status();
    expect(s.contexts).toHaveLength(1);
    expect(s.counters.writes).toBe(5);
    expect(wb.audit()).toHaveLength(3);
    expect(wb.audit().at(-1)).toMatchObject({ action: 'write', result: 'applied', value: 24 });
  });
});
