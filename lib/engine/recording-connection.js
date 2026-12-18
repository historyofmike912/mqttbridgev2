'use strict';
/**
 * An in-memory MqttConnection stand-in that records publishes and subscriptions. Used by
 * fixtures (format §11) and tests; it never touches the network.
 */
const { EventEmitter } = require('events');

class RecordingConnection extends EventEmitter {
  /** @param {{connected?: boolean, clock?: any}} [opts] */
  constructor(opts = {}) {
    super();
    this.state = opts.connected === false ? 'stopped' : 'connected';
    this.clock = opts.clock || { now: () => Date.now() };
    /** @type {{topic: string, payload: Buffer, opts: any, ts: number}[]} */
    this.published = [];
    /** @type {{filter: string, qos: number}[]} */
    this.subscribed = [];
    this.unsubscribed = [];
    this.will = null;
    /** @type {Array<() => any>} */
    this.hooks = [];
    this.failPublish = null;
    this.sent = 0;
  }

  async start() {
    await this._runHooks();
    this.setState('connected');
  }

  /** Same contract as MqttConnection.beforeConnect. @param {() => any} fn */
  beforeConnect(fn) {
    this.hooks.push(fn);
    return () => { this.hooks = this.hooks.filter((h) => h !== fn); };
  }

  async _runHooks() {
    for (const h of [...this.hooks]) await h();
  }

  async stop() {
    this.setState('stopped');
  }

  /** @param {string} state @param {string} [reason] */
  setState(state, reason) {
    this.state = state;
    this.emit('status', { state, reason, since: this.clock.now() });
  }

  /** @param {{filter: string, qos: number}[]} subs */
  async subscribe(subs) {
    for (const s of subs) if (!this.subscribed.some((x) => x.filter === s.filter)) this.subscribed.push(s);
  }

  /** @param {string[]} filters */
  async unsubscribe(filters) {
    this.unsubscribed.push(...filters);
    this.subscribed = this.subscribed.filter((s) => !filters.includes(s.filter));
  }

  /** @param {string} topic @param {Buffer} payload @param {any} [opts] */
  async publish(topic, payload, opts) {
    if (this.failPublish) throw this.failPublish;
    if (this.state !== 'connected') throw Object.assign(new Error('not connected'), { code: 'E_OFFLINE' });
    this.published.push({ topic, payload, opts: opts || {}, ts: this.clock.now() });
    this.sent++;
  }

  /** Simulate an incoming message. @param {string} topic @param {Buffer|string|object} payload @param {any} [packet] */
  deliver(topic, payload, packet) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
    this.emit('message', topic, buf, packet || {});
  }

  /** @param {any} will */
  setWill(will) {
    this.will = will;
  }

  async reconnect() {
    this.setState('reconnecting');
    await this._runHooks();
    this.setState('connected');
  }

  stats() {
    return { state: this.state, sent: this.sent, received: 0, errors: 0, inflight: 0, lastError: null, connectedAt: null };
  }
}

module.exports = { RecordingConnection };
