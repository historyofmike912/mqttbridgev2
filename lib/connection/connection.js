'use strict';
/**
 * MqttConnection: one mqtt.js client driven by our own reconnect scheduler.
 *
 *  - mqtt.js runs with reconnectPeriod 0; every reconnect (network failure,
 *    auth failure, proactive credential refresh, manual) goes through
 *    _schedule() and the single Backoff instance.
 *  - The in/out message stores are created here and passed to every
 *    client.reconnect(), so unacknowledged QoS 1/2 messages survive.
 *  - Credentials: before each attempt we `await credentialSource.next()`,
 *    and the mqtt.js 'reconnect' handler copies them into client.options.
 *    A proactive refresh puts new credentials on client.options, sends
 *    DISCONNECT (so the broker does not fire the Will) and closes the stream.
 *  - Subscriptions are tracked here (logical filters) and restored on every
 *    CONNACK without a session; mqtt.js `resubscribe` is disabled so there is
 *    exactly one mechanism.
 *
 * Events: 'status' (Status), 'message' (logicalTopic, payload, packet),
 *         'connect' ({sessionPresent}), 'disconnect' ({reason}).
 */
const { EventEmitter } = require('node:events');
const { Backoff } = require('./backoff');
const { classifyError, subackReason } = require('./reasons');
const { mkErr, topicMatches, getDefaultClock, nullLog } = require('./util');

const DISCONNECT_PACKET = Buffer.from([0xe0, 0x00]);

/**
 * @typedef {object} Status
 * @property {'connecting'|'connected'|'reconnecting'|'auth_failed'|'tls_error'|'stopped'} state
 * @property {string|null} reason
 * @property {number} since
 * @property {number|null} credentialExpiresAt
 */

const BEFORE_CONNECT_TIMEOUT_MS = 10000;

class MqttConnection extends EventEmitter {
  /**
   * @param {import('./resolve').ResolvedConnection} resolved
   * @param {{log?: any, clock?: any, mqtt?: any, random?: () => number}} [opts]
   */
  constructor(resolved, opts = {}) {
    super();
    this.resolved = resolved;
    this.log = opts.log || nullLog;
    this.clock = opts.clock || getDefaultClock();
    this._mqtt = opts.mqtt || require('mqtt');
    this._backoff = new Backoff({ ...resolved.reconnect, random: opts.random });
    this._incomingStore = new this._mqtt.Store();
    this._outgoingStore = new this._mqtt.Store();
    /** @type {Map<string, {qos: number}>} logical filter -> options */
    this._subs = new Map();
    /** @type {Map<string, number>} broker filter -> granted/requested qos */
    this._brokerSubs = new Map();
    this._subChain = Promise.resolve();
    this._will = resolved.will || null;
    /** @type {Array<() => any>} awaited before every CONNECT (e.g. behaviors refreshing the Will) */
    this._beforeConnect = [];
    this._client = null;
    this._creds = null;
    this._timer = null;
    this._refreshTimer = null;
    this._started = false;
    this._stopped = true;
    this._everConnectAttempted = false;
    this._attemptError = null;
    this._pendingClose = null; // 'refresh' | 'manual' while we close the stream on purpose
    this._forceCredentials = false;
    this._inflight = 0;
    this._waiters = [];
    this._warned = new Set();
    this._nextAttemptAt = null;
    this._stats = { sent: 0, received: 0, errors: 0, reconnects: 0, lastError: null, connectedAt: null };
    /** @type {Status} */
    this._status = { state: 'stopped', reason: null, since: this.clock.now(), credentialExpiresAt: null };
  }

  /** @returns {Status} */
  get status() {
    return { ...this._status };
  }

  get connected() {
    return !!(this._client && this._client.connected);
  }

  /**
   * Start connecting. Resolves after the first attempt finished (connected or
   * failed); the connection keeps retrying in the background either way.
   */
  async start() {
    if (this._started) return;
    this._started = true;
    this._stopped = false;
    this._client = this._createClient();
    const cs = this.resolved.credentialSource;
    if (cs && cs.start) cs.start(this.clock);
    const first = new Promise((resolve) => {
      this._firstOutcome = resolve;
    });
    this._setState('connecting', null);
    this._attempt();
    await first;
  }

  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._started = false;
    this._clearTimer();
    this._clearRefreshTimer();
    const cs = this.resolved.credentialSource;
    if (cs && cs.stop) cs.stop();
    const c = this._client;
    this._client = null;
    if (c) {
      await new Promise((resolve) => {
        const t = this.clock.setTimeout(() => c.end(true, {}, () => resolve()), 2000);
        c.end(!c.connected, {}, () => {
          this.clock.clearTimeout(t);
          resolve();
        });
      });
    }
    for (const w of this._waiters.splice(0)) w.reject(mkErr('E_STOPPED', 'connection stopped'));
    this._setState('stopped', null);
    this._resolveFirst();
  }

  /**
   * Close and reconnect immediately (e.g. after setWill). Graceful: sends DISCONNECT.
   * @param {string} [reason]
   */
  async reconnect(reason = 'manual reconnect') {
    if (this._stopped || !this._client) return;
    this.log.info(`mqtt ${this.resolved.id}: reconnecting (${reason})`);
    if (this._client.connected) {
      this._closeStream('manual');
    } else {
      this._clearTimer();
      this._schedule('manual', reason);
    }
  }

  /**
   * Register an async hook awaited before every connection attempt, before CONNECT is built
   * (so a Will set inside it is the one sent). Returns an unregister function.
   * @param {() => any} fn
   * @returns {() => void}
   */
  beforeConnect(fn) {
    this._beforeConnect.push(fn);
    return () => {
      const i = this._beforeConnect.indexOf(fn);
      if (i >= 0) this._beforeConnect.splice(i, 1);
    };
  }

  /**
   * Set (or clear with null) the Will. Applies on the next (re)connect.
   * @param {{topic: string, payload: Buffer|string, qos?: number, retain?: boolean, properties?: object}|null} will
   */
  setWill(will) {
    this._will = will ? { ...will, payload: Buffer.isBuffer(will.payload) ? will.payload : Buffer.from(will.payload ?? '') } : null;
  }

  /**
   * @param {Array<{filter: string, qos?: number}|string>} list
   * @returns {Promise<{filter: string, qos: number}[]>} broker subscriptions now active (or pending when offline)
   */
  async subscribe(list) {
    const items = (Array.isArray(list) ? list : [list]).map((s) => (typeof s === 'string' ? { filter: s } : s));
    const maxQos = this.resolved.constraints.maxQos;
    const next = new Map(this._subs);
    for (const s of items) {
      if (!s || typeof s.filter !== 'string' || !s.filter) throw mkErr('E_SUBSCRIBE', 'subscribe: filter must be a non-empty string');
      next.set(s.filter, { qos: Math.min(s.qos ?? 0, maxQos) });
    }
    this._desiredBrokerSubs(next); // validates topic policy + limits before committing
    const added = items.filter((s) => !this._subs.has(s.filter)).map((s) => s.filter);
    this._subs = next;
    try {
      return await this._sync();
    } catch (e) {
      for (const f of added) this._subs.delete(f);
      throw e;
    }
  }

  /** @param {string[]|string} filters */
  async unsubscribe(filters) {
    for (const f of Array.isArray(filters) ? filters : [filters]) this._subs.delete(f);
    return this._sync();
  }

  /**
   * Publish to a logical topic.
   * @param {string} topic
   * @param {Buffer|string} payload
   * @param {{qos?: 0|1|2, retain?: boolean, properties?: object, contentType?: string}} [opts]
   * @returns {Promise<{topic: string}>}  broker topic actually used
   */
  async publish(topic, payload, opts = {}) {
    if (!this._client) throw mkErr('E_NOT_STARTED', 'connection is not started');
    const r = this.resolved;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload == null ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload));
    const qos = opts.qos ?? r.publish.qos;
    let retain = opts.retain ?? r.publish.retain;
    if (qos > r.constraints.maxQos) {
      this._stats.errors++;
      throw mkErr('E_CONSTRAINT', `QoS ${qos} is not allowed by ${r.provider} (max ${r.constraints.maxQos})`);
    }
    if (retain && r.constraints.retain === 'forbidden') {
      this._warnOnce('retain', `mqtt ${r.id}: ${r.provider} does not support retained messages; sending without retain`);
      retain = false;
    }
    const max = r.publish.maxPayloadBytes;
    if (max && buf.length > max) {
      this._stats.errors++;
      throw mkErr('E_PAYLOAD_TOO_LARGE', `payload of ${buf.length} bytes exceeds the ${max}-byte limit for ${r.provider}`, { size: buf.length, limit: max });
    }
    const mapped = r.topicMapper.outbound(topic, { qos, retain, properties: opts.properties, contentType: opts.contentType });
    /** @type {any} */
    const pubOpts = { qos, retain };
    if (r.mqttOptions.protocolVersion === 5) {
      const props = { ...(mapped.properties || {}) };
      if (r.publish.messageExpiryIntervalSec != null && props.messageExpiryInterval == null) props.messageExpiryInterval = r.publish.messageExpiryIntervalSec;
      if (opts.contentType && props.contentType == null) props.contentType = opts.contentType;
      if (Object.keys(props).length) pubOpts.properties = props;
    }
    await this._acquire();
    const client = this._client;
    try {
      if (!client) throw mkErr('E_STOPPED', 'connection stopped');
      await new Promise((resolve, reject) => {
        client.publish(mapped.topic, buf, pubOpts, (err) => (err ? reject(err) : resolve()));
      });
      this._stats.sent++;
      return { topic: mapped.topic };
    } catch (e) {
      this._stats.errors++;
      this._stats.lastError = { message: e.message, code: e.code, at: this.clock.now() };
      throw e;
    } finally {
      this._release();
    }
  }

  stats() {
    const cs = this.resolved.credentialSource;
    return {
      state: this._status.state,
      reason: this._status.reason,
      sent: this._stats.sent,
      received: this._stats.received,
      errors: this._stats.errors,
      inflight: this._inflight,
      queued: this._waiters.length,
      reconnects: this._stats.reconnects,
      lastError: this._stats.lastError,
      connectedAt: this._stats.connectedAt,
      nextAttemptAt: this._nextAttemptAt,
      subscriptions: [...this._subs.keys()],
      credentialExpiresAt: cs && cs.expiresAt ? cs.expiresAt() : null,
    };
  }

  /* ----------------------------------------------------------- internals */

  _createClient() {
    const r = this.resolved;
    /** @type {any} */
    const o = { ...r.mqttOptions, incomingStore: this._incomingStore, outgoingStore: this._outgoingStore, reconnectPeriod: 0, manualConnect: true, resubscribe: false };
    const presetTransform = r.mqttOptions.transformWsUrl;
    o.transformWsUrl = (url, opts, client) => {
      if (this._creds && this._creds.wsUrl) return this._creds.wsUrl;
      return presetTransform ? presetTransform(url, opts, client) : url;
    };
    const client = this._mqtt.connect(r.url, o);
    client.on('connect', (connack) => this._onConnect(client, connack));
    client.on('reconnect', () => this._applyConnectOptions(client));
    client.on('close', () => this._onClose(client));
    client.on('error', (err) => this._onError(client, err));
    client.on('message', (topic, payload, packet) => this._onMessage(client, topic, payload, packet));
    client.on('disconnect', (packet) => {
      const rc = packet && packet.reasonCode;
      this._attemptError = this._attemptError || mkErr('E_SERVER_DISCONNECT', `server sent DISCONNECT (0x${Number(rc || 0).toString(16)})`, { reasonCode: rc });
    });
    return client;
  }

  /** Copy current credentials + Will into client.options (mqtt.js builds CONNECT from them). */
  _applyConnectOptions(client) {
    const c = this._creds || {};
    const o = client.options;
    if ('username' in c) o.username = c.username;
    if ('password' in c) o.password = c.password;
    if (c.authenticationData) o.properties = { ...(o.properties || {}), authenticationData: c.authenticationData };
    o.will = this._mappedWill();
    if (!o.will) delete o.will;
  }

  _mappedWill() {
    const w = this._will;
    if (!w) return undefined;
    const r = this.resolved;
    try {
      const m = r.topicMapper.outbound(w.topic, { qos: w.qos, retain: w.retain, properties: w.properties });
      /** @type {any} */
      const will = {
        topic: m.topic,
        payload: w.payload,
        qos: Math.min(w.qos ?? 0, r.constraints.maxQos),
        retain: r.constraints.retain === 'forbidden' ? false : !!w.retain,
      };
      if (r.mqttOptions.protocolVersion === 5 && w.properties) will.properties = w.properties;
      return will;
    } catch (e) {
      this._warnOnce('will', `mqtt ${r.id}: Will topic '${w.topic}' rejected: ${e.message}`);
      return undefined;
    }
  }

  async _attempt() {
    this._timer = null;
    this._nextAttemptAt = null;
    if (this._stopped || !this._client) return;
    const cs = this.resolved.credentialSource;
    try {
      this._creds = cs ? await cs.next({ force: this._forceCredentials }) : {};
      this._forceCredentials = false;
    } catch (e) {
      if (this._stopped) return;
      const cls = classifyError(e);
      this._recordError(e);
      this.log.warn(`mqtt ${this.resolved.id}: cannot obtain credentials: ${e.message}`);
      this._setState('auth_failed', `credentials: ${e.message}`);
      this._schedule('auth', cls.reason);
      this._resolveFirst();
      return;
    }
    if (this._stopped || !this._client) return;
    // Pre-connect hooks (the engine refreshes the Will here, so a new bdSeq is in the CONNECT
    // that starts the session). Each is awaited, bounded, and may not fail the attempt.
    for (const fn of [...this._beforeConnect]) {
      let t;
      try {
        await Promise.race([
          Promise.resolve().then(fn),
          new Promise((_, reject) => { t = this.clock.setTimeout(() => reject(mkErr('E_TIMEOUT', 'beforeConnect hook timed out')), BEFORE_CONNECT_TIMEOUT_MS); }),
        ]);
      } catch (e) {
        this.log.warn(`mqtt ${this.resolved.id}: beforeConnect hook failed: ${e.message}`);
      } finally {
        if (t) this.clock.clearTimeout(t);
      }
    }
    if (this._stopped || !this._client) return;
    this._attemptError = null;
    const client = this._client;
    if (!this._everConnectAttempted) {
      this._everConnectAttempted = true;
      this._applyConnectOptions(client);
      client.connect();
    } else {
      // keep the stores: mqtt.js replaces them with empty ones when called without opts
      client.reconnect({ incomingStore: this._incomingStore, outgoingStore: this._outgoingStore });
    }
  }

  _onConnect(client, connack) {
    if (client !== this._client) return;
    this._backoff.reset();
    this._stats.connectedAt = this.clock.now();
    this._attemptError = null;
    const sessionPresent = !!(connack && connack.sessionPresent);
    this._setState('connected', null);
    if (!sessionPresent || this.resolved.mqttOptions.clean) this._brokerSubs.clear();
    this._sync().catch((e) => this.log.warn(`mqtt ${this.resolved.id}: resubscribe failed: ${e.message}`));
    this._scheduleRefresh();
    this.emit('connect', { sessionPresent });
    this._resolveFirst();
  }

  _onError(client, err) {
    if (client !== this._client) return;
    if (!this._attemptError) this._attemptError = err;
    this._recordError(err);
    this.log.debug(`mqtt ${this.resolved.id}: ${err.message}`, { code: err.code });
  }

  _onClose(client) {
    if (client !== this._client || this._stopped) return;
    this._clearRefreshTimer();
    const wasConnected = this._status.state === 'connected';
    let kind;
    let reason;
    if (this._pendingClose) {
      kind = this._pendingClose;
      reason = kind === 'refresh' ? 'credential refresh' : 'manual reconnect';
      this._pendingClose = null;
      if (this._closeFallback) this.clock.clearTimeout(this._closeFallback);
      this._closeFallback = null;
    } else if (this._attemptError) {
      const cls = classifyError(this._attemptError, this.resolved.mqttOptions.protocolVersion);
      kind = cls.kind === 'auth' ? 'auth' : cls.kind === 'tls' ? 'tls' : 'network';
      reason = cls.reason;
    } else {
      kind = 'network';
      reason = wasConnected ? 'connection lost' : 'connection closed before CONNACK';
    }
    if (wasConnected) this.emit('disconnect', { reason, kind });
    if (kind === 'auth') {
      this._forceCredentials = true;
      this._setState('auth_failed', reason);
    } else if (kind === 'tls') {
      this._setState('tls_error', reason);
    } else {
      this._setState('reconnecting', reason);
    }
    this._schedule(kind, reason);
    this._resolveFirst();
  }

  _onMessage(client, rawTopic, payload, packet) {
    if (client !== this._client) return;
    this._stats.received++;
    const r = this.resolved;
    let m;
    try {
      m = r.topicMapper.inbound(rawTopic, packet);
    } catch (e) {
      this.log.warn(`mqtt ${r.id}: cannot map inbound topic '${rawTopic}': ${e.message}`);
      return;
    }
    if (!m) return;
    if (r.topicMapper.aggregatesSubscriptions) {
      let ok = false;
      for (const f of this._subs.keys()) {
        if (topicMatches(f, m.topic) || topicMatches(f, rawTopic)) {
          ok = true;
          break;
        }
      }
      if (!ok) {
        this.log.debug(`mqtt ${r.id}: dropping '${m.topic}' (no matching logical subscription)`);
        return;
      }
    }
    packet.rawTopic = rawTopic;
    if (m.properties) packet.mappedProperties = m.properties;
    this.emit('message', m.topic, payload, packet);
  }

  /** Single scheduler for every reconnect path. */
  _schedule(kind, reason) {
    if (this._stopped) return;
    this._clearTimer();
    const delay = this._backoff.next(kind);
    this._stats.reconnects++;
    this._nextAttemptAt = this.clock.now() + delay;
    if (delay > 0) {
      this.log.info(`mqtt ${this.resolved.id}: reconnect in ${delay} ms (${reason || kind})`);
      this._timer = this.clock.setTimeout(() => this._attempt(), delay);
    } else {
      // immediate (refresh/manual): a cancellable microtask, not a 0 ms timer
      const token = { immediate: true };
      this._timer = token;
      Promise.resolve().then(() => {
        if (this._timer === token) this._attempt();
      });
    }
  }

  _scheduleRefresh() {
    this._clearRefreshTimer();
    const cs = this.resolved.credentialSource;
    const at = cs && cs.refreshAt ? cs.refreshAt() : null;
    if (at == null) return;
    const delay = Math.max(0, at - this.clock.now());
    this._refreshTimer = this.clock.setTimeout(() => {
      this._refreshTimer = null;
      this._refresh().catch((e) => this.log.warn(`mqtt ${this.resolved.id}: credential refresh failed: ${e.message}`));
    }, delay);
  }

  /** Proactive refresh: new credentials on client.options, then close the stream; _onClose reconnects at once. */
  async _refresh() {
    if (this._stopped || !this._client || !this._client.connected) return;
    const cs = this.resolved.credentialSource;
    let creds;
    try {
      creds = await cs.next({ force: true, reason: 'refresh' });
    } catch (e) {
      // Keep the working connection; try again later (but before expiry).
      this._recordError(e);
      const exp = cs.expiresAt ? cs.expiresAt() : null;
      const retryIn = exp ? Math.max(1000, Math.min(30000, (exp - this.clock.now()) / 2)) : 30000;
      this.log.warn(`mqtt ${this.resolved.id}: credential refresh failed, retrying in ${retryIn} ms: ${e.message}`);
      this._refreshTimer = this.clock.setTimeout(() => {
        this._refreshTimer = null;
        this._refresh().catch(() => {});
      }, retryIn);
      return;
    }
    if (this._stopped || !this._client || !this._client.connected) return;
    this._creds = creds;
    this._applyConnectOptions(this._client);
    this.log.info(`mqtt ${this.resolved.id}: refreshing credentials (expires ${creds.expiresAt ? new Date(creds.expiresAt).toISOString() : 'never'})`);
    this._closeStream('refresh');
  }

  /** Close the current stream on purpose: DISCONNECT first (no Will), destroy as a fallback. */
  _closeStream(kind) {
    const client = this._client;
    if (!client || !client.stream) return;
    this._pendingClose = kind;
    const stream = client.stream;
    try {
      if (client.connected && stream.writable) stream.end(DISCONNECT_PACKET);
      else stream.destroy();
    } catch (e) {
      stream.destroy();
    }
    this._closeFallback = this.clock.setTimeout(() => {
      this._closeFallback = null;
      if (!stream.destroyed) stream.destroy();
    }, 1000);
  }

  _desiredBrokerSubs(subs) {
    const list = [...subs].map(([filter, o]) => ({ filter, qos: o.qos }));
    const desired = this.resolved.topicMapper.subscribeFilters(list);
    const max = this.resolved.constraints.maxSubscriptions;
    if (max && desired.length > max) throw mkErr('E_TOPIC_POLICY', `${this.resolved.provider} allows at most ${max} subscriptions per connection; ${desired.length} needed`);
    return desired;
  }

  /** Bring broker subscriptions in line with this._subs (serialised). */
  _sync() {
    const run = async () => {
      const client = this._client;
      const desired = this._desiredBrokerSubs(this._subs);
      if (!client || !client.connected) return desired.map((d) => ({ ...d, pending: true }));
      const want = new Map(desired.map((d) => [d.filter, d.qos]));
      const add = desired.filter((d) => this._brokerSubs.get(d.filter) !== d.qos);
      const remove = [...this._brokerSubs.keys()].filter((f) => !want.has(f));
      if (remove.length) {
        await client.unsubscribeAsync(remove);
        for (const f of remove) this._brokerSubs.delete(f);
      }
      if (add.length) {
        const req = {};
        for (const d of add) req[d.filter] = { qos: d.qos };
        let granted;
        try {
          granted = await client.subscribeAsync(req);
        } catch (e) {
          // mqtt.js rejects the whole SUBSCRIBE when any filter gets a failure code;
          // the SUBACK (e.packet.granted) still tells us which ones succeeded.
          if (!(e.packet && Array.isArray(e.packet.granted))) throw mkErr('E_SUBSCRIBE', `subscribe failed: ${e.message}`, { cause: e });
          const topics = Object.keys(req);
          granted = e.packet.granted.map((qos, i) => ({ topic: topics[i], qos }));
        }
        const failed = [];
        for (const g of granted || []) {
          if (g.qos >= 0x80 || g.qos > 2) failed.push(`${g.topic}: ${subackReason(g.qos)}`);
          else this._brokerSubs.set(g.topic, g.qos);
        }
        if (failed.length) throw mkErr('E_SUBSCRIBE', `subscription refused: ${failed.join('; ')}`);
      }
      return [...this._brokerSubs].map(([filter, qos]) => ({ filter, qos }));
    };
    const p = this._subChain.then(run, run);
    this._subChain = p.catch(() => {});
    return p;
  }

  _acquire() {
    const max = this.resolved.publish.maxInflight || 100;
    if (this._inflight < max) {
      this._inflight++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => this._waiters.push({ resolve, reject })).then(() => {
      this._inflight++;
    });
  }

  _release() {
    this._inflight--;
    const w = this._waiters.shift();
    if (w) w.resolve();
  }

  _recordError(e) {
    this._stats.errors++;
    this._stats.lastError = { message: e.message, code: e.code, at: this.clock.now() };
  }

  _setState(state, reason) {
    if (this._status.state === state && this._status.reason === reason) return;
    const cs = this.resolved.credentialSource;
    this._status = { state, reason: reason || null, since: this.clock.now(), credentialExpiresAt: cs && cs.expiresAt ? cs.expiresAt() : null };
    this.emit('status', { ...this._status });
  }

  _warnOnce(key, msg) {
    if (this._warned.has(key)) return;
    this._warned.add(key);
    this.log.warn(msg);
  }

  _resolveFirst() {
    if (this._firstOutcome) {
      const f = this._firstOutcome;
      this._firstOutcome = null;
      f();
    }
  }

  _clearTimer() {
    if (this._timer && !this._timer.immediate) this.clock.clearTimeout(this._timer);
    this._timer = null;
    this._nextAttemptAt = null;
  }

  _clearRefreshTimer() {
    if (this._refreshTimer) this.clock.clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
  }
}

module.exports = { MqttConnection };
