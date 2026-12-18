import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const hostState = require('../../lib/behaviors/host_state');
const { createManualClock } = require('../../lib/clock');
const { JsonStore } = require('../../lib/engine/store');

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };

function fakeApi(role, { params = { host_id: 'SCADA' }, store } = {}) {
  const clock = createManualClock(1000);
  const events = [];
  const raw = [];
  const listeners = new Map();
  const api = {
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    integration: { id: 'i', name: 'I', role },
    params,
    store: store || new JsonStore({ file: null, clock }),
    publishRaw: async (m) => { raw.push(Object.assign({}, m, { json: JSON.parse(m.payload.toString()) })); },
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); return () => {}; },
    emit(name, data) { events.push({ name, data }); for (const f of listeners.get(name) || []) f(data); },
  };
  return { api, events, raw, clock };
}

const state = (api, host, online, timestamp) => api.emit('sparkplug.state', { host, msg: timestamp === undefined ? (online ? 'ONLINE' : 'OFFLINE') : { online, timestamp } });

describe('host_state: host', () => {
  it('registers an offline Will and publishes online with the same timestamp, retained', async () => {
    const { api, raw, clock } = fakeApi('host');
    const h = await hostState.create({}, api);
    await h.start();
    clock.set(5000);
    const will = h.willMessage();
    expect(will.topic).toBe('spBv1.0/STATE/SCADA');
    expect(JSON.parse(will.payload.toString())).toEqual({ online: false, timestamp: 5000 });
    expect(will).toMatchObject({ qos: 1, retain: true });
    clock.set(6000);
    await h.onConnect();
    expect(raw).toEqual([expect.objectContaining({ topic: 'spBv1.0/STATE/SCADA', qos: 1, retain: true, json: { online: true, timestamp: 5000 } })]);
    expect(h.vars().host).toMatchObject({ id: 'SCADA', online: true });
  });

  it('republishes online with a newer timestamp when its STATE is set offline while connected', async () => {
    const { api, raw, clock } = fakeApi('host');
    const h = await hostState.create({}, api);
    await h.start();
    h.willMessage();
    await h.onConnect();
    clock.set(2000);
    state(api, 'SCADA', false, 9000);
    await settle();
    expect(raw[1].json).toEqual({ online: true, timestamp: 9001 });
    state(api, 'OTHER', false, 9000);
    state(api, 'SCADA', true, 9500);
    await settle();
    expect(raw).toHaveLength(2);
  });

  it('publishes offline on a graceful stop; no STATE without a host id', async () => {
    const { api, raw } = fakeApi('host');
    const h = await hostState.create({}, api);
    await h.start();
    h.willMessage();
    await h.onConnect();
    await h.stop();
    expect(raw[raw.length - 1].json.online).toBe(false);
    const none = fakeApi('host', { params: { host_id: '' } });
    const h2 = await hostState.create({}, none.api);
    expect(h2.willMessage()).toBeUndefined();
    await h2.onConnect();
    expect(none.raw).toHaveLength(0);
  });
});

describe('host_state: edge', () => {
  it('emits host.online / host.offline on transitions of the primary host only', async () => {
    const { api, events } = fakeApi('edge');
    const h = await hostState.create({}, api);
    await h.start();
    state(api, 'SCADA', true, 100);
    state(api, 'SCADA', true, 100);
    state(api, 'OTHER', false, 200);
    state(api, 'SCADA', false, 300);
    const names = events.filter((e) => e.name.startsWith('host.')).map((e) => e.name);
    expect(names).toEqual(['host.online', 'host.offline']);
    expect(h.vars().host).toMatchObject({ id: 'SCADA', primary_online: false, timestamp: 300 });
  });

  it('ignores STATE messages older than the last accepted one', async () => {
    const { api } = fakeApi('edge');
    const h = await hostState.create({}, api);
    await h.start();
    state(api, 'SCADA', true, 500);
    state(api, 'SCADA', false, 400);
    expect(h.primary()).toEqual({ online: true, timestamp: 500 });
    expect(h.status().counters.stale).toBe(1);
  });

  it('accepts Sparkplug 2.2 ONLINE/OFFLINE strings', async () => {
    const { api } = fakeApi('edge');
    const h = await hostState.create({}, api);
    await h.start();
    state(api, 'SCADA', true);
    expect(h.primary().online).toBe(true);
    expect(hostState.parseState('OFFLINE')).toEqual({ online: false, timestamp: null });
    expect(hostState.parseState('{"online":true,"timestamp":3}')).toEqual({ online: true, timestamp: 3 });
    expect(hostState.parseState(42)).toBeNull();
  });

  it('onHostOffline release releases held writes (writeback.release) without touching the kill switch', async () => {
    const { api, events } = fakeApi('edge');
    const h = await hostState.create({ onHostOffline: 'release' }, api);
    await h.start();
    state(api, 'SCADA', true, 1);
    state(api, 'SCADA', false, 2);
    state(api, 'SCADA', true, 3);
    const wb = events.filter((e) => e.name.startsWith('writeback.'));
    expect(wb).toEqual([
      { name: 'writeback.release', data: expect.objectContaining({ reason: 'primary host offline' }) },
    ]);
  });

  it('release_after waits, and is cancelled when the host returns in time', async () => {
    const { api, events, clock } = fakeApi('edge');
    const h = await hostState.create({ onHostOffline: 'release_after:30s' }, api);
    await h.start();
    state(api, 'SCADA', true, 1);
    state(api, 'SCADA', false, 2);
    clock.advance(10000);
    state(api, 'SCADA', true, 3);
    clock.advance(60000);
    expect(events.filter((e) => e.name.startsWith('writeback.'))).toEqual([]);
    state(api, 'SCADA', false, 4);
    clock.advance(30000);
    expect(events.filter((e) => e.name === 'writeback.release')).toHaveLength(1);
  });

  it('keep does nothing to writes; an initial offline is not a transition from online', async () => {
    const { api, events } = fakeApi('edge');
    const h = await hostState.create({ onHostOffline: 'keep' }, api);
    await h.start();
    state(api, 'SCADA', false, 1);
    expect(events.find((e) => e.name === 'host.offline').data.initial).toBe(true);
    state(api, 'SCADA', true, 2);
    state(api, 'SCADA', false, 3);
    expect(events.filter((e) => e.name.startsWith('writeback.'))).toEqual([]);
  });

  it('forgets the primary state on disconnect, so the retained STATE re-triggers host.online', async () => {
    const { api, events } = fakeApi('edge');
    const h = await hostState.create({}, api);
    await h.start();
    state(api, 'SCADA', true, 1);
    h.onDisconnect();
    state(api, 'SCADA', true, 1);
    expect(events.filter((e) => e.name === 'host.online')).toHaveLength(2);
  });

  it('can be seeded from the store and has no primary without a host id', async () => {
    const clock = createManualClock(0);
    const store = new JsonStore({ file: null, clock, initial: { host_state: { online: true, timestamp: 10 } } });
    const { api, events } = fakeApi('edge', { store });
    const h = await hostState.create({}, api);
    await h.start();
    expect(events[0]).toMatchObject({ name: 'host.online', data: { initial: true } });
    const none = await hostState.create({}, fakeApi('edge', { params: { host_id: '' } }).api);
    expect(none.vars().host.primary_online).toBe(true);
  });
});
