import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const sf = require('../../lib/behaviors/store_and_forward');
const { createManualClock } = require('../../lib/clock');

const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function setup(options = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-'))) {
  const clock = createManualClock(1000);
  const published = [];
  const raw = [];
  let fail = false;
  const api = {
    integration: { id: 'sdlt' }, clock, log: { debug() {}, info() {}, warn() {}, error() {} },
    publish: async (route, o) => { if (fail) throw new Error('down'); published.push({ route, ...o }); },
    publishRaw: async (m) => { if (fail) throw new Error('down'); raw.push(m); },
  };
  const b = sf.create({ dir, ...options }, api);
  return { b, api, clock, published, raw, dir, setFail: (v) => { fail = v; } };
}
const ctx = (v, ts, trigger = 'cov') => ({ trigger, partial: true, group: { key: 'site', device: undefined, asset: {} }, points: [{ uuid: 'a', value: v, ts, quality: 1, externalName: 'A' }] });

describe('store_and_forward (values mode)', () => {
  it('passes through while online', async () => {
    const { b } = setup();
    await b.start();
    await b.onConnect();
    expect(b.beforeRender({ name: 'tele' }, ctx(1, 1))).toBeUndefined();
  });

  it('queues while offline and replays in order with historical=true and original ts', async () => {
    const { b, clock, published, dir } = setup();
    await b.start();
    await b.onDisconnect('net');
    expect(b.beforeRender({ name: 'tele' }, ctx(1, 1000))).toEqual({ skip: true });
    clock.advance(60000);
    expect(b.beforeRender({ name: 'tele' }, ctx(2, 61000))).toEqual({ skip: true });
    expect(b.beforeRender({ name: 'tele' }, ctx(3, 61000, 'birth'))).toBeUndefined(); // not a queued trigger
    await b.flush();
    expect(fs.readFileSync(path.join(dir, 'sdlt.sf.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    await b.onConnect();
    await settle();
    expect(published.map((p) => [p.route, p.points[0].value, p.points[0].ts, p.points[0].historical, p.trigger])).toEqual([
      ['tele', 1, 1000, true, 'cov'], ['tele', 2, 61000, true, 'cov'],
    ]);
    expect(published[0].group).toMatchObject({ key: 'site' });
    expect(b.size().messages).toBe(0);
    await b.flush();
    expect(fs.readFileSync(path.join(dir, 'sdlt.sf.jsonl'), 'utf8')).toBe('');
  });

  it('keeps live data behind the backlog while replaying (preserveOrder)', async () => {
    const { b, published, setFail } = setup();
    await b.start();
    await b.onDisconnect();
    b.beforeRender({ name: 'tele' }, ctx(1, 1));
    setFail(true);
    await b.onConnect();
    await settle();
    expect(b.size().messages).toBe(1); // replay failed, kept
    setFail(false);
    expect(b.beforeRender({ name: 'tele' }, ctx(2, 2))).toEqual({ skip: true }); // queued behind, replay kicked
    await settle();
    expect(published.map((p) => p.points[0].value)).toEqual([1, 2]);
  });

  it('survives a restart (disk queue)', async () => {
    const a = setup();
    await a.b.start();
    await a.b.onDisconnect();
    a.b.beforeRender({ name: 'tele' }, ctx(1, 1));
    await a.b.stop();
    const b2 = setup({}, a.dir);
    await b2.b.start();
    expect(b2.b.size().messages).toBe(1);
    await b2.b.onConnect();
    await settle();
    expect(b2.published).toHaveLength(1);
  });

  it('is bounded: drop-oldest and drop-newest', async () => {
    const o = setup({ maxMessages: 3 });
    await o.b.start(); await o.b.onDisconnect();
    for (let i = 1; i <= 5; i++) o.b.beforeRender({ name: 'tele' }, ctx(i, i));
    expect(o.b.peek().map((e) => e.points[0].value)).toEqual([3, 4, 5]);
    expect(o.b.status().counters.dropped).toBe(2);

    const n = setup({ maxMessages: 3, policy: 'drop-newest' });
    await n.b.start(); await n.b.onDisconnect();
    for (let i = 1; i <= 5; i++) n.b.beforeRender({ name: 'tele' }, ctx(i, i));
    expect(n.b.peek().map((e) => e.points[0].value)).toEqual([1, 2, 3]);

    const by = setup({ maxBytes: 1024 });
    await by.b.start(); await by.b.onDisconnect();
    for (let i = 1; i <= 20; i++) by.b.beforeRender({ name: 'tele' }, ctx(i, i));
    expect(by.b.size().bytes).toBeLessThanOrEqual(1024);
    expect(by.b.peek().at(-1).points[0].value).toBe(20);
  });

  it('drops entries older than maxAge on replay; route filter', async () => {
    const { b, clock, published } = setup({ maxAge: '1h', routes: ['tele'] });
    await b.start(); await b.onDisconnect();
    b.beforeRender({ name: 'tele' }, ctx(1, 1));
    expect(b.beforeRender({ name: 'state' }, ctx(9, 1))).toBeUndefined();
    clock.advance(2 * 3600000);
    b.beforeRender({ name: 'tele' }, ctx(2, 2));
    await b.onConnect();
    await settle();
    expect(published.map((p) => p.points[0].value)).toEqual([2]);
    expect(b.status().counters.expired).toBe(1);
  });
});

describe('store_and_forward (messages mode)', () => {
  it('captures rendered messages and replays them raw', async () => {
    const { b, raw } = setup({ mode: 'messages' });
    await b.start(); await b.onDisconnect();
    expect(b.beforeRender({ name: 'tele' }, ctx(1, 1))).toBeUndefined();
    b.capture({ topic: 'S/a', payload: Buffer.from('{"v":1}'), qos: 1, route: 'tele' });
    b.capture({ topic: 'S/b', payload: { v: 2 }, qos: 1 });
    await b.onConnect();
    await settle();
    expect(raw.map((m) => [m.topic, Buffer.isBuffer(m.payload) ? m.payload.toString() : m.payload, m.qos])).toEqual([['S/a', '{"v":1}', 1], ['S/b', { v: 2 }, 1]]);
  });
});
