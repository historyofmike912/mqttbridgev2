'use strict';
/** Integration event bus: emit(name, data) / on(name, fn) → off(). Listener errors are isolated. */
class Bus {
  /** @param {any} [log] */
  constructor(log) {
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map();
    this.log = log;
  }
  /** @param {string} name @param {Function} fn @returns {() => void} */
  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
    return () => this.off(name, fn);
  }
  /** @param {string} name @param {Function} fn */
  off(name, fn) {
    const s = this.listeners.get(name);
    if (s) s.delete(fn);
  }
  /** @param {string} name @param {any} data */
  emit(name, data) {
    const fns = [...(this.listeners.get(name) || []), ...(name !== '*' ? this.listeners.get('*') || [] : [])];
    for (const fn of fns) {
      try {
        const r = fn(data, name);
        if (r && typeof r.catch === 'function') r.catch((e) => this.log && this.log.warn('event listener failed', { event: name, error: e.message }));
      } catch (e) {
        if (this.log) this.log.warn('event listener failed', { event: name, error: /** @type {Error} */ (e).message });
      }
    }
  }
  clear() {
    this.listeners.clear();
  }
}
module.exports = { Bus };
