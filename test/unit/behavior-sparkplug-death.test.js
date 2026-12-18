import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const sessionDeath = require('../../lib/behaviors/session_death');
const { createManualClock } = require('../../lib/clock');
const { JsonStore } = require('../../lib/engine/store');

function fakeApi(role, { store, connState = 'stopped', render } = {}) {
  const clock = createManualClock(0);
  const session = { started: 0, epoch: 0 };
  const reconnects = [];
  const api = {
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    integration: { id: 'i', name: 'I', role },
    params: { group_id: 'G', node_id: 'N' },
    session,
    store: store || new JsonStore({ file: null, clock }),
    connection: { stats: () => ({ state: connState }), reconnect: async (r) => { reconnects.push(r); } },
    render: render || (async (route) => [{ topic: `spBv1.0/G/NDEATH/N`, payload: { metrics: [{ name: 'bdSeq', value: session.epoch }] }, buffer: Buffer.from(`bdSeq=${session.epoch}`) }]),
    emit() {},
    on() { return () => {}; },
  };
  return { api, session, reconnects };
}

const ndeath = (bdSeq, node = 'N') => ({ t: { group: 'G', type: 'NDEATH', node, device: '' }, topic: `spBv1.0/G/NDEATH/${node}`, msg: { seq: null, metrics: bdSeq === undefined ? [] : [{ name: 'bdSeq', value: bdSeq }] } });
const nbirth = (bdSeq, node = 'N') => ({ t: { group: 'G', type: 'NBIRTH', node, device: '' }, topic: `spBv1.0/G/NBIRTH/${node}`, msg: { seq: 0, metrics: [{ name: 'bdSeq', value: bdSeq }] } });

describe('session_death: edge', () => {
  it('the Will is the rendered NDEATH route and carries the same bdSeq as session.epoch', async () => {
    const { api, session } = fakeApi('edge');
    const d = await sessionDeath.create({}, api);
    const will = await d.willMessage(undefined);
    await d.start();
    expect(session.epoch).toBe(0);
    expect(will).toEqual({ topic: 'spBv1.0/G/NDEATH/N', payload: Buffer.from('bdSeq=0'), qos: 1, retain: false });
  });

  it('increments once per used session, not per connect attempt, and wraps at 256', async () => {
    const { api, session } = fakeApi('edge');
    const d = await sessionDeath.create({}, api);
    await d.willMessage();
    expect(session.epoch).toBe(0);
    await d.willMessage(); // a failed connect attempt: same epoch
    expect(session.epoch).toBe(0);
    await d.onConnect();
    await d.willMessage(); // reconnect after a session
    expect(session.epoch).toBe(1);
    for (let i = 0; i < 255; i++) { await d.onConnect(); await d.willMessage(); }
    expect(session.epoch).toBe(0);
  });

  it('persists the epoch so a restart moves to the next one', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock });
    const a = fakeApi('edge', { store });
    const d1 = await sessionDeath.create({}, a.api);
    await d1.willMessage(); await d1.onConnect(); await d1.willMessage();
    expect(a.session.epoch).toBe(1);
    const b = fakeApi('edge', { store });
    const d2 = await sessionDeath.create({}, b.api);
    await d2.willMessage();
    expect(b.session.epoch).toBe(2);
    expect(store.getSync('session_death')).toMatchObject({ epoch: 2 });
  });

  it('reconnects when the Will was set on an already-connected shared connection (opt-in)', async () => {
    const { api, reconnects } = fakeApi('edge', { connState: 'connected' });
    const d = await sessionDeath.create({ reconnectIfWillStale: true }, api);
    await d.willMessage();
    await d.onConnect();
    expect(reconnects).toHaveLength(1);
    const off = fakeApi('edge', { connState: 'connected' });
    const d2 = await sessionDeath.create({}, off.api);
    await d2.willMessage();
    await d2.onConnect();
    expect(off.reconnects).toHaveLength(0);
  });

  it('honors qos/retain options and falls back to the given will when the route cannot render', async () => {
    const { api } = fakeApi('edge', { render: async () => [] });
    const d = await sessionDeath.create({ qos: 0 }, api);
    expect(await d.willMessage({ topic: 'x' })).toEqual({ topic: 'x' });
    const ok = await sessionDeath.create({ qos: 0, retain: true }, fakeApi('edge').api);
    expect(await ok.willMessage()).toMatchObject({ qos: 0, retain: true });
  });

  it('host role has no Will', async () => {
    const { api } = fakeApi('host');
    const d = await sessionDeath.create({}, api);
    expect(await d.willMessage({ topic: 'keep' })).toBeUndefined();
  });
});

describe('session_death: host', () => {
  it('drops an NDEATH whose bdSeq differs from the current NBIRTH', async () => {
    const { api } = fakeApi('host');
    const d = await sessionDeath.create({}, api);
    await d.afterInbound({}, nbirth(5));
    expect(d.birth('G/N')).toBe(5);
    expect(await d.beforeInbound({}, ndeath(4))).toEqual({ drop: true });
    expect(await d.beforeInbound({}, ndeath(undefined))).toEqual({ drop: true });
    const ok = await d.beforeInbound({}, ndeath(5));
    expect(ok.drop).toBeUndefined();
    expect(d.status().counters.ignored).toBe(2);
  });

  it('compares bdSeq values of any width (UInt64 strings, Int64 numbers)', async () => {
    const { api } = fakeApi('host');
    const d = await sessionDeath.create({}, api);
    await d.afterInbound({}, nbirth('18446744073709551615'));
    expect((await d.beforeInbound({}, ndeath('18446744073709551615'))).drop).toBeUndefined();
    await d.afterInbound({}, nbirth(7, 'M'));
    expect((await d.beforeInbound({}, ndeath(7, 'M'))).drop).toBeUndefined();
  });

  it('scopes a valid NDEATH to the node points of the persisted registry', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock, initial: { points: {
      u1: { attrs: { sparkplug_group: 'G', edge_node_id: 'N', device_id: 'D' } },
      u2: { attrs: { sparkplug_group: 'G', edge_node_id: 'N', device_id: '' } },
      u3: { attrs: { sparkplug_group: 'G', edge_node_id: 'OTHER', device_id: 'D' } },
      u4: { attrs: { sparkplug_group: 'H', edge_node_id: 'N', device_id: 'D' } },
    } } });
    const { api } = fakeApi('host', { store });
    const d = await sessionDeath.create({}, api);
    await d.afterInbound({}, nbirth(1));
    expect(await d.beforeInbound({}, ndeath(1))).toEqual({ vars: { deathScope: ['u1', 'u2'] } });
    const dd = { t: { group: 'G', type: 'DDEATH', node: 'N', device: 'D' }, msg: { seq: 3, metrics: [] } };
    expect(await d.beforeInbound({}, dd)).toEqual({ vars: { deathScope: ['u1'] } });
  });

  it('falls back to a captures scope when the registry has no points', async () => {
    const { api } = fakeApi('host');
    const d = await sessionDeath.create({}, api);
    expect(await d.beforeInbound({}, ndeath(1))).toEqual({ vars: { deathScope: { group: 'G', node: 'N' } } });
  });

  it('acceptUnknown: false drops an NDEATH for a node without a known birth; validate: false accepts all', async () => {
    const strict = await sessionDeath.create({ acceptUnknown: false }, fakeApi('host').api);
    expect(await strict.beforeInbound({}, ndeath(1))).toEqual({ drop: true });
    const legacy = await sessionDeath.create({ validate: false }, fakeApi('host').api);
    await legacy.afterInbound({}, nbirth(1));
    expect((await legacy.beforeInbound({}, ndeath(99))).drop).toBeUndefined();
  });

  it('persists births in the store', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock });
    const d = await sessionDeath.create({}, fakeApi('host', { store }).api);
    await d.afterInbound({}, nbirth(9));
    expect(store.getSync('session_death')).toMatchObject({ births: { 'G/N': 9 } });
  });
});
