import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const pinned = require('../../lib/behaviors/pinned_names');

function memStore() {
  const m = new Map();
  return { m, async get(k) { return m.get(k); }, async set(k, v) { m.set(k, v); }, async del(k) { m.delete(k); }, keys: (p) => [...m.keys()].filter((k) => k.startsWith(p)) };
}
function setup(options = {}, store = memStore()) {
  const warns = [];
  const log = { debug() {}, info() {}, warn: (m, f) => warns.push({ m, f }), error: (m, f) => warns.push({ m, f, error: true }) };
  return { p: pinned.create(options, { store, log, clock: { now: () => 1 } }), store, warns };
}

describe('pinned_names', () => {
  it('freezes the first rendered name and warns on drift', async () => {
    const { p, warns } = setup();
    expect(await p.pinName({ uuid: 'u1', device: 'D' }, 'supply_temp')).toBe('supply_temp');
    expect(await p.pinName({ uuid: 'u1', device: 'D' }, 'supply_air_temp')).toBe('supply_temp');
    expect(warns.filter((w) => /drift/.test(w.m))).toHaveLength(1);
    await p.pinName({ uuid: 'u1', device: 'D' }, 'supply_air_temp'); // same drift: warn once
    expect(warns.filter((w) => /drift/.test(w.m))).toHaveLength(1);
    expect(p.status().drift).toMatchObject([{ uuid: 'u1', pinned: 'supply_temp', rendered: 'supply_air_temp' }]);
  });

  it('survives restarts through the store', async () => {
    const store = memStore();
    await setup({}, store).p.pinName({ uuid: 'u1', device: 'D' }, 'a');
    const { p } = setup({}, store);
    expect(await p.pinName({ uuid: 'u1', device: 'D' }, 'renamed')).toBe('a');
  });

  it('operator pins (integration `pinned`) always win', async () => {
    const { p } = setup({ pinned: { u1: 'Fixed' } });
    expect(await p.pinName({ uuid: 'u1', device: 'D' }, 'x')).toBe('Fixed');
  });

  it('collision: withhold leaves the newcomer unpinned until the name frees up', async () => {
    const { p, warns } = setup({ collisions: 'withhold' });
    await p.pinName({ uuid: 'u1', device: 'D' }, 'temp');
    expect(await p.pinName({ uuid: 'u2', device: 'D' }, 'temp')).toBe('temp'); // engine withholds it
    expect(p.get('u2')).toBe(null);
    expect(p.status().collisions).toMatchObject([{ name: 'temp', holder: 'u1', uuids: ['u2'], mode: 'withhold' }]);
    expect(warns.some((w) => /collision/.test(w.m))).toBe(true);
    // same name on another device is fine
    expect(await p.pinName({ uuid: 'u3', device: 'E' }, 'temp')).toBe('temp');
    expect(p.get('u3').name).toBe('temp');
    await p.reset('u1');
    expect(await p.pinName({ uuid: 'u2', device: 'D' }, 'temp')).toBe('temp');
    expect(p.get('u2').name).toBe('temp');
  });

  it('collision: suffix picks the first free suffix and pins it', async () => {
    const { p } = setup({ collisions: 'suffix' });
    await p.pinName({ uuid: 'u1', device: 'D' }, 'temp');
    expect(await p.pinName({ uuid: 'u2', device: 'D' }, 'temp')).toBe('temp_2');
    expect(await p.pinName({ uuid: 'u3', device: 'D' }, 'temp')).toBe('temp_3');
    expect(await p.pinName({ uuid: 'u2', device: 'D' }, 'temp')).toBe('temp_2');
  });

  it('collision: error is logged as an error', async () => {
    const { p, warns } = setup({ collisions: 'error' });
    await p.pinName({ uuid: 'u1', device: 'D' }, 'temp');
    await p.pinName({ uuid: 'u2', device: 'D' }, 'temp');
    expect(warns.some((w) => w.error && /collision/.test(w.m))).toBe(true);
  });

  it('integration scope makes names unique across devices; collisions mode defaults from export', async () => {
    const store = memStore();
    const p = pinned.create({ scope: 'integration' }, { store, log: { debug() {}, info() {}, warn() {}, error() {} }, protocol: { roles: { edge: { export: { collisions: 'suffix' } } } } });
    await p.pinName({ uuid: 'u1', device: 'D' }, 'temp');
    expect(await p.pinName({ uuid: 'u2', device: 'E' }, 'temp')).toBe('temp_2');
  });

  it('keeps the name when a point moves device', async () => {
    const { p } = setup();
    await p.pinName({ uuid: 'u1', device: 'D' }, 'temp');
    expect(await p.pinName({ uuid: 'u1', device: 'E' }, 'temp')).toBe('temp');
    expect(await p.pinName({ uuid: 'u9', device: 'D' }, 'temp')).toBe('temp'); // D's name is free now
    expect(p.get('u9').name).toBe('temp');
  });
});
