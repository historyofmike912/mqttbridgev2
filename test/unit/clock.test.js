import { describe, it, expect } from 'vitest';
import clock from '../../lib/clock.js';

describe('clock', () => {
  it('default clock uses real time', () => {
    const t = clock.now();
    expect(Math.abs(t - Date.now())).toBeLessThan(1000);
    const h = clock.setTimeout(() => {}, 10000);
    clock.clearTimeout(h);
  });

  it('manual clock fires timers in order on advance', () => {
    const c = clock.createManualClock(1000);
    const log = [];
    c.setTimeout(() => log.push(['b', c.now()]), 200);
    c.setTimeout(() => log.push(['a', c.now()]), 100);
    const iv = c.setInterval(() => log.push(['i', c.now()]), 150);
    const cancelled = c.setTimeout(() => log.push('never'), 50);
    c.clearTimeout(cancelled);
    c.advance(320);
    expect(log).toEqual([['a', 1100], ['i', 1150], ['b', 1200], ['i', 1300]]);
    expect(c.now()).toBe(1320);
    c.clearInterval(iv);
    c.advance(1000);
    expect(log).toHaveLength(4);
    expect(c.pending()).toBe(0);
  });

  it('timers scheduled from callbacks run within the same advance', () => {
    const c = clock.createManualClock(0);
    const log = [];
    c.setTimeout(() => { log.push(c.now()); c.setTimeout(() => log.push(c.now()), 10); }, 10);
    c.set(25);
    expect(log).toEqual([10, 20]);
  });
});
