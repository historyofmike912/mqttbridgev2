'use strict';
/**
 * Persistent KV store for one integration, backed by local/state/<integration>.json.
 * Writes are debounced and atomic (write temp file + rename). A store without a file is memory-only
 * (used by fixtures and preview).
 */
const fs = require('fs');
const path = require('path');
const { systemClock, nullLog } = require('./util');

class JsonStore {
  /**
   * @param {{file?: string|null, clock?: any, log?: any, debounceMs?: number, initial?: Record<string, any>}} [opts]
   */
  constructor(opts = {}) {
    this.file = opts.file || null;
    this.clock = opts.clock || systemClock;
    this.log = opts.log || nullLog;
    this.debounceMs = opts.debounceMs === undefined ? 500 : opts.debounceMs;
    /** @type {Record<string, any>} */
    this.data = Object.assign({}, opts.initial || {});
    this._timer = null;
    this._writing = null;
    this._dirty = false;
  }

  async load() {
    if (!this.file) return this;
    try {
      const txt = await fs.promises.readFile(this.file, 'utf8');
      const obj = JSON.parse(txt);
      if (obj && typeof obj === 'object') this.data = Object.assign(obj, this.data);
    } catch (e) {
      const err = /** @type {NodeJS.ErrnoException} */ (e);
      if (err.code !== 'ENOENT') this.log.warn('state file unreadable; starting empty', { file: this.file, error: err.message });
    }
    return this;
  }

  /** @param {string} key */
  async get(key) {
    return clone(this.data[key]);
  }

  /** Synchronous read for engine internals. @param {string} key */
  getSync(key) {
    return this.data[key];
  }

  /** @param {string} key @param {any} val */
  async set(key, val) {
    if (val === undefined) return this.del(key);
    this.data[key] = clone(val);
    this._schedule();
  }

  /** @param {string} key */
  async del(key) {
    if (key in this.data) {
      delete this.data[key];
      this._schedule();
    }
  }

  /** @param {string} [prefix] @returns {string[]} */
  keys(prefix) {
    const ks = Object.keys(this.data);
    return prefix ? ks.filter((k) => k.startsWith(prefix)) : ks;
  }

  snapshot() {
    return clone(this.data);
  }

  _schedule() {
    this._dirty = true;
    if (!this.file || this._timer) return;
    this._timer = this.clock.setTimeout(() => {
      this._timer = null;
      this.flush().catch((e) => this.log.error('state write failed', { file: this.file, error: e.message }));
    }, this.debounceMs);
  }

  async flush() {
    if (this._timer) {
      this.clock.clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this.file || !this._dirty) return;
    if (this._writing) await this._writing;
    if (!this._dirty) return;
    this._dirty = false;
    const file = this.file;
    const body = JSON.stringify(this.data, null, 2);
    this._writing = (async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmp, body);
      await fs.promises.rename(tmp, file);
    })();
    try {
      await this._writing;
    } catch (e) {
      this._dirty = true;
      throw e;
    } finally {
      this._writing = null;
    }
  }

  async close() {
    await this.flush();
  }
}

/** @param {any} v */
function clone(v) {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v));
}

module.exports = { JsonStore };
