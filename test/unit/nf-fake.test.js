import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const fakeMod = require('../../lib/nf/fake');
const { createManualClock } = require('../../lib/clock');

let clock; let nf;
beforeEach(() => {
  clock = createManualClock(Date.parse('2026-10-08T00:00:00Z'));
  nf = fakeMod.create({ clock });
  nf.addPoints([
    { uuid: 'sp', name: 'SAT-SP', layer: 'hpl:bacnet:1', attrs: { device_id: '1' }, layers: { model: { class: 'sp', equipRef: 'AHU-1' } }, value: 18, writable: true, units: 'DEGREES_CELSIUS' },
    { uuid: 'sat', name: 'SAT', layer: 'hpl:bacnet:1', attrs: { device_id: '1' }, layers: { model: { class: 'sensor', equipRef: 'AHU-1' } }, value: 13 },
  ]);
});

describe('fake nf: points', () => {
  it('queries structured queries across layers and returns PointViews', async () => {
    const r = await nf.points.query({ and: [{ field: { property: 'equipRef', text: 'AHU-1' } }, { not: { field: { property: 'class', text: 'sensor' } } }] }, { layer: 'model' });
    expect(r.map((p) => p.uuid)).toEqual(['sp']);
    expect(r[0]).toMatchObject({ layer: 'hpl:bacnet:1', attrs: { device_id: '1', 'model.equipRef': 'AHU-1' }, value: 18, writable: true, units: 'DEGREES_CELSIUS', class: 'sp' });
    expect((await nf.points.query({ field: { property: 'name', text: 'SAT*', wildcard: true } })).length).toBe(2);
  });

  it('upserts, writes data, emits updates, marks stale', async () => {
    const seen = [];
    nf.points.observe({ uuids: ['new'] }, (u) => seen.push(u));
    await nf.points.upsert([{ uuid: 'new', layer: 'hpl:mqtt:x', name: 'n', attrs: { k: 1 } }]);
    await nf.points.writeData([{ uuid: 'new', layer: 'hpl:mqtt:x', values: [{ ts: 2, value: 'b' }, { ts: 1, value: 'a' }] }]);
    expect(seen.map((s) => s.value)).toEqual(['a', 'b']);
    expect(nf.history('new')).toHaveLength(2);
    await nf.points.markStale(['new'], clock.now() + 10);
    const l = await nf.points.latest(['new']);
    expect(l.new).toMatchObject({ value: 'b', quality: 0, status: { stale: true } });
    expect(nf.calls.upsert[0][0].attrs).toEqual({ k: 1 });
  });
});

describe('fake nf: command service model', () => {
  it('writes the top of the priority array and records actions; lower priorities wait', async () => {
    const actions = [];
    nf.commands.observe({ uuid: 'sp' }, (a) => actions.push(a));
    const c = await nf.commands.start({ name: 'a', durationMs: 60000 });
    await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 21, priority: 10 }] });
    expect(nf.getPoint('sp').value).toBe(21);
    expect(actions.map((a) => a.type)).toEqual(['CLEAR_WRITEBACK_READ', 'WRITE']);
    const low = nf.externalWrite('sp', 30, { priority: 12 });
    expect(nf.getPoint('sp').value).toBe(21); // not on top
    expect(actions).toHaveLength(2);
    nf.externalWrite('sp', 25, { priority: 8 });
    expect(nf.getPoint('sp').value).toBe(25);
    expect(actions[2]).toMatchObject({ type: 'WRITE', value: 25 });
    expect(Object.keys(nf.priorityArray('sp'))).toEqual(['8', '10', '12']);
    expect(low.commandId).toBeTruthy();
  });

  it('clear reverts to the saved value when the array empties', async () => {
    const actions = [];
    nf.commands.observe({}, (a) => actions.push(a));
    const c = await nf.commands.start({ name: 'a', durationMs: 60000 });
    await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 21, priority: 10 }] });
    const r = await nf.commands.clear(c.id, [{ uuid: 'sp', priority: 10 }]);
    expect(r.errors).toEqual([]);
    expect(nf.getPoint('sp').value).toBe(18);
    expect(actions.at(-1)).toMatchObject({ type: 'CLEAR_WRITEBACK_WRITE', value: 18 });
    expect((await nf.commands.clear(c.id, [{ uuid: 'sp' }])).errors).toHaveLength(1);
    expect(nf.command(c.id).active).toBe(true); // clear does not end the command
  });

  it('cancelOnConflict refuses an occupied slot, even our own (like the real service)', async () => {
    const c = await nf.commands.start({ name: 'a', durationMs: 60000 });
    nf.externalWrite('sp', 30, { priority: 10 });
    let r = await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 21, priority: 10 }], cancelOnConflict: true });
    expect(r.errors).toEqual([{ uuid: 'sp', message: 'Exclusivity violation' }]);
    r = await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sat', value: 1, priority: 10, cancelOnConflict: true }] });
    expect(r.errors).toEqual([]);
    r = await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sat', value: 2, priority: 10, cancelOnConflict: true }] });
    expect(r.errors[0].message).toMatch(/Exclusivity/);
    // without the flag, last write wins and takes the slot over
    await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 22, priority: 10 }] });
    expect(nf.effective('sp')).toMatchObject({ commandId: c.id, value: 22 });
  });

  it('expires commands on the clock and reverts', async () => {
    const ended = [];
    nf.commands.observe({}, (a) => { if (a.type === 'END_COMPLETE') ended.push(a); });
    const c = await nf.commands.start({ name: 'ttl', durationMs: 30 * 60000 });
    await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 21, priority: 10 }] });
    clock.advance(29 * 60000);
    expect(nf.getPoint('sp').value).toBe(21);
    await nf.commands.extend(c.id, clock.now() + 5 * 60000);
    clock.advance(4 * 60000);
    expect(nf.getPoint('sp').value).toBe(21);
    clock.advance(61000);
    expect(nf.getPoint('sp').value).toBe(18);
    expect(ended).toMatchObject([{ commandId: c.id, value: 'expired' }]);
    await expect(nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 1 }] })).rejects.toMatchObject({ inactiveCommand: true });
    expect(await nf.commands.get({ name: 'ttl' })).toBe(null);
  });

  it('names are unique while running; start adopts', async () => {
    const a = await nf.commands.start({ name: 'n', durationMs: 1000 });
    const b = await nf.commands.start({ name: 'n', durationMs: 1000 });
    expect(b).toMatchObject({ id: a.id, adopted: true });
    await nf.commands.cancel(a.id);
    const c = await nf.commands.start({ name: 'n', durationMs: 1000 });
    expect(c.id).not.toBe(a.id);
    expect((await nf.commands.start({ name: 'p' })).persistent).toBe(true);
    await expect(nf.commands.start({ expiresAt: clock.now() - 1 })).rejects.toThrow(/future/);
  });

  it('device errors inside a command become pending backoff writes, retried later', async () => {
    const c = await nf.commands.start({ name: 'a', durationMs: 60000 });
    nf.setWriteError('sp', 'device offline');
    const r = await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 21, priority: 10 }], cancelOnError: true });
    expect(r.errors).toEqual([]);
    expect(nf.command(c.id).active).toBe(true);
    const got = await nf.commands.get({ id: c.id });
    expect(got.pendingWrites).toMatchObject([{ uuid: 'sp', status: 'BACKOFF', error: 'device offline' }]);
    expect(nf.getPoint('sp').status.error).toBe('device offline');
    nf.setWriteError('sp', null); // retried
    expect(nf.getPoint('sp').value).toBe(21);
    expect((await nf.commands.get({ id: c.id })).pendingWrites).toEqual([]);
  });

  it('cancelOnError ends the command on a reply error', async () => {
    const c = await nf.commands.start({ name: 'a', durationMs: 60000 });
    await nf.commands.write({ commandId: c.id, writes: [{ uuid: 'sp', value: 21, priority: 10 }, { uuid: 'missing', value: 1, priority: 10 }], cancelOnError: true });
    expect(nf.command(c.id).active).toBe(false);
    expect(nf.getPoint('sp').value).toBe(18);
  });

  it('error injection and call recording', async () => {
    nf.failNext('start', new Error('boom'));
    await expect(nf.commands.start({ name: 'x', durationMs: 1 })).rejects.toThrow('boom');
    expect(nf.calls.start).toHaveLength(1);
    expect(nf.calls.all.at(-1).method).toBe('start');
  });

  it('files', async () => {
    await nf.files.write('/local/integrations/a.json', { a: 1 });
    expect(JSON.parse(await nf.files.read('local/integrations/a.json'))).toEqual({ a: 1 });
    expect(await nf.files.list('local/integrations')).toEqual(['a.json']);
    expect(await nf.files.read('x')).toBe(null);
  });
});
