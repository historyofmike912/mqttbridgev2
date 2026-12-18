'use strict';

/**
 * Default clock (docs/internals.md, "Conventions"). Modules take an injected
 * clock so tests can substitute fake timers; this is the real one.
 *
 * @type {import('./types').Clock}
 */
const clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms, ...args) => setTimeout(fn, ms, ...args),
  clearTimeout: (h) => clearTimeout(h),
  setInterval: (fn, ms, ...args) => setInterval(fn, ms, ...args),
  clearInterval: (h) => clearInterval(h),
};

/**
 * Build a manually-advanced clock for tests and fixtures. Timers fire only
 * from `advance()` / `runAll()`, in due-time order.
 *
 * @param {number} [start=0] initial epoch ms
 * @returns {import('./types').Clock & {advance(ms: number): void, set(ms: number): void, pending(): number}}
 */
function createManualClock(start = 0) {
  let now = start;
  let nextId = 1;
  /** @type {Map<number, {due: number, fn: Function, args: any[], every: number|null}>} */
  const timers = new Map();

  function schedule(fn, ms, args, every) {
    const id = nextId++;
    timers.set(id, { due: now + Math.max(0, ms || 0), fn, args, every });
    return id;
  }

  function runUntil(target) {
    for (;;) {
      let best = null;
      for (const [id, t] of timers) {
        if (t.due <= target && (!best || t.due < best[1].due || (t.due === best[1].due && id < best[0]))) best = [id, t];
      }
      if (!best) break;
      const [id, t] = best;
      now = Math.max(now, t.due);
      if (t.every != null) t.due = now + Math.max(1, t.every);
      else timers.delete(id);
      t.fn(...t.args);
    }
    now = Math.max(now, target);
  }

  return {
    now: () => now,
    setTimeout: (fn, ms, ...args) => schedule(fn, ms, args, null),
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms, ...args) => schedule(fn, ms, args, ms || 0),
    clearInterval: (id) => { timers.delete(id); },
    advance(ms) { runUntil(now + ms); },
    set(ms) { runUntil(ms); },
    pending: () => timers.size,
  };
}

module.exports = clock;
module.exports.clock = clock;
module.exports.createManualClock = createManualClock;
