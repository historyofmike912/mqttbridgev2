import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const scheduler = require('../../lib/behaviors/scheduler');
const { createManualClock } = require('../../lib/clock');

const settle = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const S = 1000;

function pt(uuid, value, extra = {}) { return { uuid, value, quality: 1, ts: 0, map: {}, ...extra }; }

function setup({ options = {}, routes, groups, failPublish } = {}) {
  const clock = createManualClock(0);
  const published = [];
  const listeners = new Map();
  const api = {
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    integration: { id: 'i', role: 'edge' },
    publish: async (route, o) => {
      if (failPublish && failPublish()) throw new Error('offline');
      published.push({ at: clock.now(), route, key: o.group.key, trigger: o.trigger, partial: o.partial, points: o.points.map((p) => ({ uuid: p.uuid, value: p.value, changed: p.changed, trigger: p.trigger })) });
    },
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); },
    emit(name, d) { const f = listeners.get(name); if (f) f(d); },
  };
  const s = scheduler.create({ routeList: routes || [{ name: 'pointset', trigger: ['interval', 'cov', 'heartbeat'] }], ...options }, api);
  if (groups) s.setGroups(groups);
  return { s, clock, published, api };
}

const groupA = () => [{ key: 'AHU-1', device: 'AHU-1', points: [pt('a', 1), pt('b', 10)] }];

describe('scheduler: interval', () => {
  it('publishes the full group every full_every', async () => {
    const { s, clock, published } = setup({ options: { defaults: { full_every: '10s', cov: false } }, routes: [{ name: 'r', trigger: 'interval' }], groups: groupA() });
    await s.start();
    clock.advance(9 * S); await settle();
    expect(published).toHaveLength(0);
    clock.advance(1 * S); await settle();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ route: 'r', key: 'AHU-1', trigger: 'interval', partial: false });
    expect(published[0].points.map((p) => p.uuid)).toEqual(['a', 'b']);
    clock.advance(20 * S); await settle();
    expect(published).toHaveLength(3);
  });

  it('defaults full_every to 60 s for interval routes and ignores routes without scheduler triggers', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: ['interval'] }, { name: 'birth', trigger: ['birth'] }], groups: groupA() });
    await s.start();
    clock.advance(60 * S); await settle();
    expect(published.map((p) => p.route)).toEqual(['r']);
    expect(Object.keys(s.status().routes)).toEqual(['r']);
  });
});

describe('scheduler: cov', () => {
  it('publishes changed points only (partial), coalescing a burst', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: 'cov' }], groups: groupA() });
    await s.start();
    // initial members are pending: first update flushes both? only changed ones are sent
    s.onPointUpdate(pt('a', 2));
    s.onPointUpdate(pt('a', 3));
    clock.advance(0); await settle();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ trigger: 'cov' });
    // never-published points count as changed
    expect(published[0].points.map((p) => [p.uuid, p.value, p.trigger])).toEqual([['a', 3, 'cov'], ['b', 10, 'cov']]);
    s.onPointUpdate(pt('b', 11));
    clock.advance(0); await settle();
    expect(published[1]).toMatchObject({ partial: true, points: [{ uuid: 'b', value: 11, changed: true, trigger: 'cov' }] });
    s.onPointUpdate(pt('b', 11)); // same value
    clock.advance(0); await settle();
    expect(published).toHaveLength(2);
  });

  it('applies absolute and percent deadbands against the last published value', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: 'cov' }], options: { defaults: { deadband: 0.5 } }, groups: [{ key: 'g', points: [pt('a', 20)] }] });
    await s.start();
    s.onPointUpdate(pt('a', 20)); clock.advance(0); await settle(); // first publish
    expect(published).toHaveLength(1);
    s.onPointUpdate(pt('a', 20.3)); clock.advance(0); await settle();
    s.onPointUpdate(pt('a', 20.4)); clock.advance(0); await settle();
    expect(published).toHaveLength(1); // drift accumulates against 20, still < 0.5
    s.onPointUpdate(pt('a', 20.5)); clock.advance(0); await settle();
    expect(published).toHaveLength(2);

    const p = setup({ routes: [{ name: 'r', trigger: 'cov' }], options: { defaults: { deadband_percent: 10 } }, groups: [{ key: 'g', points: [pt('a', 100)] }] });
    await p.s.start();
    p.s.onPointUpdate(pt('a', 100)); p.clock.advance(0); await settle();
    p.s.onPointUpdate(pt('a', 109)); p.clock.advance(0); await settle();
    expect(p.published).toHaveLength(1);
    p.s.onPointUpdate(pt('a', 111)); p.clock.advance(0); await settle();
    expect(p.published).toHaveLength(2);
  });

  it('per-point deadband from the mapping, and quality changes always count', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: 'cov' }], groups: [{ key: 'g', points: [pt('a', 1, { map: { cov_increment: 5 } })] }] });
    await s.start();
    s.onPointUpdate(pt('a', 1, { map: { cov_increment: 5 } })); clock.advance(0); await settle();
    s.onPointUpdate(pt('a', 4, { map: { cov_increment: 5 } })); clock.advance(0); await settle();
    expect(published).toHaveLength(1);
    s.onPointUpdate(pt('a', 4, { quality: 0, map: { cov_increment: 5 } })); clock.advance(0); await settle();
    expect(published).toHaveLength(2);
  });

  it('min_interval rate-limits and coalesces per group', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: 'cov' }], options: { defaults: { min_interval: '5s' } }, groups: [{ key: 'g', points: [pt('a', 0)] }] });
    await s.start();
    s.onPointUpdate(pt('a', 1)); clock.advance(0); await settle();
    expect(published).toHaveLength(1);
    for (let i = 2; i <= 6; i++) { clock.advance(S); s.onPointUpdate(pt('a', i)); await settle(); }
    // 5 s after the first publish one coalesced message with the latest value
    expect(published).toHaveLength(2);
    // the coalesced message carries the latest value at send time
    expect(published[1]).toMatchObject({ at: 5 * S, points: [{ value: 6 }] });
    clock.advance(5 * S); await settle();
    expect(published).toHaveLength(2); // nothing new since
    s.onPointUpdate(pt('a', 7)); clock.advance(0); await settle();
    expect(published).toHaveLength(3);
  });

  it('cov partial: false sends the whole group', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: 'cov' }], options: { defaults: { partial: false } }, groups: groupA() });
    await s.start();
    s.onPointUpdate(pt('a', 5)); clock.advance(0); await settle();
    s.onPointUpdate(pt('a', 6)); clock.advance(0); await settle();
    expect(published[1]).toMatchObject({ partial: false });
    expect(published[1].points.map((p) => [p.uuid, p.trigger])).toEqual([['a', 'cov'], ['b', 'cov']]);
  });
});

describe('scheduler: heartbeat (max_interval)', () => {
  it('guarantees every point is published at least every max_interval (DMCE ≤ 60 s)', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: ['cov', 'heartbeat'] }], options: { defaults: { max_interval: '60s' } }, groups: groupA() });
    await s.start();
    s.onPointUpdate(pt('a', 2)); clock.advance(0); await settle(); // cov publishes a (and new b)
    const lastSeen = { a: 0, b: 0 };
    for (let t = 0; t < 600; t += 7) {
      clock.advance(7 * S);
      if (t % 21 === 0) s.onPointUpdate(pt('a', t)); // a changes now and then
      await settle();
      for (const p of published) for (const x of p.points) lastSeen[x.uuid] = Math.max(lastSeen[x.uuid], p.at);
      expect(clock.now() - lastSeen.b).toBeLessThanOrEqual(60 * S);
      expect(clock.now() - lastSeen.a).toBeLessThanOrEqual(60 * S);
    }
    const hb = published.filter((p) => p.trigger === 'heartbeat');
    expect(hb.length).toBeGreaterThan(5);
    expect(hb[0].points.every((p) => p.trigger === 'heartbeat')).toBe(true);
  });

  it('heartbeat_payload: due sends only the stale points', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: ['cov', 'heartbeat'] }], options: { defaults: { max_interval: '60s', heartbeat_payload: 'due' } }, groups: groupA() });
    await s.start();
    s.onPointUpdate(pt('a', 2)); clock.advance(0); await settle();
    clock.advance(30 * S); s.onPointUpdate(pt('a', 3)); await settle(); clock.advance(0); await settle();
    clock.advance(30 * S); await settle();
    const hb = published.filter((p) => p.trigger === 'heartbeat');
    expect(hb).toHaveLength(1);
    expect(hb[0]).toMatchObject({ partial: true, points: [{ uuid: 'b' }] });
  });

  it('an interval publish resets the heartbeat clock', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: ['interval', 'heartbeat'] }], options: { defaults: { full_every: '30s', max_interval: '60s' } }, groups: groupA() });
    await s.start();
    for (let i = 0; i < 180; i++) { clock.advance(S); await settle(2); }
    expect(published.every((p) => p.trigger === 'interval')).toBe(true);
    expect(published).toHaveLength(6);
  });
});

describe('scheduler: runtime rates, groups and connectivity', () => {
  it('config.rates (UDMI sample_rate_sec / sample_limit_sec) per device', async () => {
    const { s, clock, published, api } = setup({ routes: [{ name: 'r', trigger: ['interval', 'cov'] }], options: { defaults: { full_every: '60s' } },
      groups: [{ key: 'A', device: 'A', points: [pt('a', 1)] }, { key: 'B', device: 'B', points: [pt('b', 1)] }] });
    await s.start();
    api.emit('config.rates', { device: 'A', sample_rate_sec: 10, sample_limit_sec: 5 });
    expect(s.rates('r', 'A')).toMatchObject({ fullEvery: 10000, minInterval: 5000 });
    expect(s.rates('r', 'B')).toMatchObject({ fullEvery: 60000, minInterval: 0 });
    clock.advance(60 * S); await settle();
    const byKey = (k) => published.filter((p) => p.key === k && p.trigger === 'interval').length;
    expect(byKey('A')).toBe(6);
    expect(byKey('B')).toBe(1);
    api.emit('config.rates', { device: 'A', reset: true });
    expect(s.rates('r', 'A').fullEvery).toBe(60000);
  });

  it('group membership changes: new points count as changed, removed groups stop', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: ['interval', 'cov'] }], options: { defaults: { full_every: '10s' } }, groups: groupA() });
    await s.start();
    s.setGroups([{ key: 'AHU-2', points: [pt('c', 1)] }]);
    clock.advance(10 * S); await settle();
    expect(published.map((p) => p.key)).toEqual(['AHU-2']);
  });

  it('pulls groups from api.groups and refreshes on unknown points', async () => {
    const { s, clock, published, api } = setup({ routes: [{ name: 'r', trigger: ['cov'] }] });
    let list = [{ key: 'g', points: [pt('a', 1)] }];
    api.groups = () => new Map(list.map((g) => [g.key, g]));
    await s.start();
    list = [{ key: 'g', points: [pt('a', 1), pt('z', 1)] }];
    s.onPointUpdate(pt('z', 2)); clock.advance(0); await settle();
    expect(published[0].points.map((p) => p.uuid)).toContain('z');
  });

  it('pauses while offline and republishes on reconnect', async () => {
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: ['interval', 'heartbeat'] }], options: { defaults: { full_every: '10s', max_interval: '15s' } }, groups: groupA() });
    await s.start();
    await s.onDisconnect('x');
    clock.advance(60 * S); await settle();
    expect(published).toHaveLength(0);
    expect(s.status().counters.suppressed).toBeGreaterThan(0);
    await s.onConnect(); await settle();
    expect(published).toHaveLength(1);
    expect(clock.pending()).toBeLessThan(10); // no runaway timers
  });

  it('a failed publish keeps points pending for the next attempt', async () => {
    let fail = true;
    const { s, clock, published } = setup({ routes: [{ name: 'r', trigger: ['cov'] }], groups: [{ key: 'g', points: [pt('a', 1)] }], failPublish: () => fail });
    await s.start();
    s.onPointUpdate(pt('a', 2)); clock.advance(0); await settle();
    expect(published).toHaveLength(0);
    expect(s.status().counters.errors).toBe(1);
    fail = false;
    s.onPointUpdate(pt('a', 2)); clock.advance(0); await settle();
    expect(published).toHaveLength(1);
  });

  it('trigger() forces a publish; status reports groups', async () => {
    const { s, published } = setup({ routes: [{ name: 'r', trigger: ['cov'] }], groups: groupA() });
    await s.start();
    await s.trigger('r', 'interval');
    expect(published).toHaveLength(1);
    expect(s.status().routes.r.groups[0]).toMatchObject({ key: 'AHU-1', points: 2, published: 1 });
    await s.stop();
  });
});
