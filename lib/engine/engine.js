'use strict';
/**
 * Engine (internals §8): loads local/connections/*.json and local/integrations/*.json, shares one
 * MqttConnection per connection profile, starts/stops integrations, reload() restarts only what
 * changed, and hosts the localhost driver/admin server.
 */
const fs = require('fs');
const path = require('path');
const { Integration } = require('./integration');
const { createDriverServer } = require('./driver-server');
const { FileSecrets } = require('./secrets');
const { resolveDeps } = require('./deps');
const { hashOf, childLog, nullLog, systemClock, errMessage, codedError } = require('./util');

class Engine {
  /**
   * @param {object} opts
   * @param {any} opts.nf
   * @param {any} [opts.log]
   * @param {any} [opts.clock]
   * @param {string} [opts.root]       app root (default cwd); config under <root>/local
   * @param {any} [opts.registry]      ProtocolRegistry; created over <root>/protocols + <root>/local/protocols when absent
   * @param {any} [opts.secrets]
   * @param {any} [opts.deps]          dependency overrides (tests)
   * @param {number} [opts.port]       driver/admin port (default MQTT_BRIDGE_PORT or 47071; 0 = ephemeral)
   * @param {boolean} [opts.serve]     start the driver/admin server (default true)
   * @param {(profile: any, ctx: {secrets: any, log: any, clock: any}) => Promise<{conn: any, resolved: any}>} [opts.createConnection]
   * @param {Record<string, any>} [opts.site]
   */
  constructor(opts) {
    this.nf = opts.nf;
    this.log = opts.log || nullLog;
    this.clock = opts.clock || systemClock;
    this.root = opts.root || process.cwd();
    this.deps = resolveDeps(opts.deps || {});
    this.registry = opts.registry || null;
    this.secrets = opts.secrets || defaultSecrets(this.deps, path.join(this.root, 'local', 'secrets'));
    this.port = opts.port === undefined ? Number(process.env.MQTT_BRIDGE_PORT) || 47071 : opts.port;
    this.serve = opts.serve !== false;
    this.createConnectionFn = opts.createConnection || null;
    this.site = opts.site || {};
    /** @type {Map<string, Integration>} */
    this.integrations = new Map();
    /** @type {Map<string, string>} */
    this.fingerprints = new Map();
    /** @type {Map<string, string>} integration id → connection key */
    this.connKeyOf = new Map();
    /** @type {Map<string, {config: any, error: string, code?: string}>} */
    this.failed = new Map();
    /** @type {Map<string, any>} id → {profile, resolved, conn, fingerprint, subsBy: Map, status}} */
    this.connections = new Map();
    this.configErrors = [];
    this.state = 'stopped';
    this.fatal = null;
    this.server = null;
    this.startedAt = null;
    this._reloading = null;
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    if (this.state === 'running' || this.state === 'starting') return;
    this.state = 'starting';
    this.fatal = null;
    try {
      if (!this.registry) {
        const { ProtocolRegistry } = this.deps.protocol;
        this.registry = new ProtocolRegistry({ dirs: [path.join(this.root, 'protocols'), path.join(this.root, 'local', 'protocols')], log: this.log });
      }
      if (this.serve) {
        this.server = createDriverServer({ engine: this, port: this.port, log: this.log });
        await this.server.start();
        this.port = this.server.port;
      }
      this.state = 'running';
      this.startedAt = this.clock.now();
      await this.reload();
    } catch (e) {
      this.fatal = errMessage(e);
      this.state = 'error';
      this.log.error('engine failed to start', { error: this.fatal });
      if (this.server) await this.server.stop().catch(() => {});
      this.server = null;
      throw e;
    }
  }

  async stop() {
    if (this.state === 'stopped') return;
    this.state = 'stopping';
    if (this._reloading) await this._reloading.catch(() => {});
    for (const integ of [...this.integrations.values()]) await this._stopIntegration(integ.id);
    for (const id of [...this.connections.keys()]) await this._closeConnection(id);
    if (this.server) await this.server.stop().catch(() => {});
    this.server = null;
    this.state = 'stopped';
  }

  health() {
    const ok = this.state === 'running' && !this.fatal && (!this.serve || !!(this.server && this.server.listening));
    return { ok, state: this.state, fatal: this.fatal, port: this.port, startedAt: this.startedAt, integrations: this.integrations.size, failed: this.failed.size };
  }

  // ------------------------------------------------------------------ config

  /** @param {string} dir */
  _readJsonDir(dir) {
    /** @type {Map<string, any>} */
    const out = new Map();
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'ENOENT') this.configErrors.push({ file: dir, message: errMessage(e) });
      return out;
    }
    for (const f of files) {
      const file = path.join(dir, f);
      try {
        const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
        const id = obj.id || f.replace(/\.json$/, '');
        obj.id = String(id);
        if (out.has(obj.id)) this.configErrors.push({ file, message: `duplicate id ${obj.id}` });
        else out.set(obj.id, obj);
      } catch (e) {
        this.configErrors.push({ file, message: errMessage(e) });
      }
    }
    return out;
  }

  /** @param {any} ref */
  _protocol(ref) {
    const id = typeof ref === 'string' ? ref : ref && ref.id;
    const version = typeof ref === 'object' && ref ? ref.version : undefined;
    if (!id) throw codedError('E_CONFIG', 'integration has no protocol');
    return this.registry.get(id, version);
  }

  /**
   * Re-read files and restart only what changed.
   * @returns {Promise<{started: string[], stopped: string[], restarted: string[], unchanged: string[], failed: {id: string, error: string}[], configErrors: any[]}>}
   */
  async reload() {
    if (this._reloading) await this._reloading.catch(() => {});
    const p = this._reload();
    this._reloading = p;
    try {
      return await p;
    } finally {
      if (this._reloading === p) this._reloading = null;
    }
  }

  async _reload() {
    const summary = { started: [], stopped: [], restarted: [], unchanged: [], failed: [], configErrors: [] };
    this.configErrors = [];
    if (this.registry && typeof this.registry.load === 'function') {
      try {
        await this.registry.load();
      } catch (e) {
        this.configErrors.push({ file: 'protocols', message: errMessage(e) });
      }
    }
    const profiles = this._readJsonDir(path.join(this.root, 'local', 'connections'));
    const configs = this._readJsonDir(path.join(this.root, 'local', 'integrations'));

    /** @type {Map<string, {config: any, profile: any, protocol: any, fp: string}>} */
    const desired = new Map();
    this.failed.clear();
    for (const [id, cfg] of configs) {
      if (cfg.enabled === false) continue;
      try {
        const profile = profiles.get(cfg.connection);
        if (!profile) throw codedError('E_CONFIG', `unknown connection ${cfg.connection}`);
        const protocol = this._protocol(cfg.protocol);
        desired.set(id, { config: cfg, profile, protocol, connKey: profile.id, setsWill: this._setsWill(protocol, cfg.role), fp: '' });
      } catch (e) {
        this.failed.set(id, { config: cfg, error: errMessage(e), code: /** @type {any} */ (e).code });
        summary.failed.push({ id, error: errMessage(e) });
      }
    }
    // One MQTT connection carries one Will. When several integrations that set a Will share a
    // profile, each of them gets its own MqttConnection (client id suffixed with the integration id
    // unless the template already contains integration.id); the others keep sharing.
    /** @type {Map<string, any[]>} */
    const willers = new Map();
    for (const d of desired.values()) if (d.setsWill) willers.set(d.profile.id, [...(willers.get(d.profile.id) || []), d]);
    for (const [pid, list] of willers) {
      if (list.length < 2) continue;
      for (const d of list) {
        d.connKey = `${pid}#${d.config.id}`;
        const cid = d.profile.clientId;
        d.profile = Object.assign({}, d.profile, { clientId: typeof cid === 'string' && cid.includes('integration.id') ? cid : `${cid || 'nf-mqtt'}-${d.config.id}` });
      }
      this.configErrors.push({ file: `connections/${pid}.json`, level: 'info', message: `integrations ${list.map((d) => d.config.id).join(', ')} each set an MQTT Will; they use separate connections (client ids suffixed with the integration id)` });
    }
    for (const d of desired.values()) d.fp = hashOf({ i: Integration.fingerprint(d.config, d.profile, d.protocol), k: d.connKey });

    // Connections whose profile changed or is no longer used: stop their integrations, close them.
    for (const [cid, entry] of [...this.connections]) {
      const users = [...desired.values()].filter((d) => d.connKey === cid);
      if (!users.length || hashOf(users[0].profile) !== entry.fingerprint) {
        for (const integ of [...this.integrations.values()]) {
          if (this.connKeyOf.get(integ.id) === cid) {
            await this._stopIntegration(integ.id);
            if (desired.has(integ.id)) summary.restarted.push(integ.id);
            else summary.stopped.push(integ.id);
          }
        }
        await this._closeConnection(cid);
      }
    }

    // Integrations removed or changed.
    for (const id of [...this.integrations.keys()]) {
      const d = desired.get(id);
      if (!d) {
        await this._stopIntegration(id);
        summary.stopped.push(id);
      } else if (d.fp !== this.fingerprints.get(id)) {
        await this._stopIntegration(id);
        if (!summary.restarted.includes(id)) summary.restarted.push(id);
      }
    }

    // Start what is missing.
    this._pendingConfigs = [...desired.values()].map((d) => d.config);
    const toStartConn = new Set();
    for (const [id, d] of desired) {
      if (this.integrations.has(id)) {
        summary.unchanged.push(id);
        continue;
      }
      try {
        const entry = await this._connection(d.profile, d.connKey, d.config);
        const integ = new Integration({
          config: d.config,
          protocol: d.protocol,
          connection: entry.conn,
          profile: d.profile,
          resolved: entry.resolved,
          nf: this.nf,
          log: this.log,
          clock: this.clock,
          root: this.root,
          deps: this.deps,
          registry: this.registry,
          site: this.site,
          subscribe: (subs) => this._subscribe(entry, id, subs),
          unsubscribe: (filters) => this._unsubscribe(entry, id, filters),
        });
        this.integrations.set(id, integ);
        this.fingerprints.set(id, d.fp);
        this.connKeyOf.set(id, d.connKey);
        try {
          await integ.start();
        } catch (e) {
          this.integrations.delete(id);
          this.fingerprints.delete(id);
          throw e;
        }
        if (!summary.restarted.includes(id)) summary.started.push(id);
        toStartConn.add(entry);
      } catch (e) {
        this.failed.set(id, { config: d.config, error: errMessage(e), code: /** @type {any} */ (e).code });
        summary.failed.push({ id, error: errMessage(e) });
        summary.restarted = summary.restarted.filter((x) => x !== id);
      }
    }
    for (const entry of toStartConn) this._startConnection(entry);
    // Close connections nobody uses (e.g. every integration on it failed to start).
    for (const [cid] of [...this.connections]) {
      if (![...this.integrations.values()].some((i) => this.connKeyOf.get(i.id) === cid)) await this._closeConnection(cid);
    }
    summary.configErrors = this.configErrors.slice();
    this.log.info('engine reloaded', { started: summary.started.length, restarted: summary.restarted.length, stopped: summary.stopped.length, failed: summary.failed.length });
    return summary;
  }

  /** @param {string} id */
  async _stopIntegration(id) {
    const integ = this.integrations.get(id);
    if (!integ) return;
    this.integrations.delete(id);
    this.fingerprints.delete(id);
    this.connKeyOf.delete(id);
    try {
      await integ.stop();
    } catch (e) {
      this.log.warn('integration stop failed', { integration: id, error: errMessage(e) });
    }
  }

  // ------------------------------------------------------------------ connections

  /**
   * @param {any} protocol @param {string} role
   * @returns {boolean} the role enables a behavior that contributes to the Will (module `setsWill`)
   */
  _setsWill(protocol, role) {
    const def = protocol && (protocol.definition || protocol);
    const b = def && def.roles && def.roles[role] && def.roles[role].behaviors;
    if (!b) return false;
    return Object.keys(b).some((name) => {
      if (b[name] === false) return false;
      try {
        return !!this.deps.behaviors.get(name).setsWill;
      } catch {
        return false;
      }
    });
  }

  /** @param {any} profile @param {string} [key] connection key (profile id, or profile#integration) @param {any} [cfg] */
  async _connection(profile, key = profile.id, cfg) {
    const existing = this.connections.get(key);
    if (existing) return existing;
    let conn;
    let resolved;
    if (this.createConnectionFn) {
      ({ conn, resolved } = await this.createConnectionFn(profile, { secrets: this.secrets, log: this.log, clock: this.clock }));
    } else {
      const C = this.deps.connection;
      const first = cfg || [...this._pendingConfigs || []].find((c) => c.connection === profile.id);
      const vars = { site: this.site, connection: { id: profile.id }, integration: first ? { id: first.id, name: first.name || first.id, role: first.role } : { id: profile.id } };
      resolved = await C.resolveConnection(profile, { secrets: this.secrets, log: this.log, clock: this.clock, vars });
      conn = new C.MqttConnection(resolved, { log: childLog(this.log, { connection: key }), clock: this.clock });
    }
    const entry = { id: key, profileId: profile.id, profile, resolved, conn, fingerprint: hashOf(profile), subsBy: new Map(), status: { state: 'stopped' }, started: false };
    if (conn && typeof conn.on === 'function') conn.on('status', (s) => { entry.status = s; });
    this.connections.set(key, entry);
    return entry;
  }

  /** @param {any} entry */
  _startConnection(entry) {
    if (entry.started || !entry.conn) return;
    entry.started = true;
    Promise.resolve()
      .then(() => entry.conn.start())
      .catch((e) => this.log.error('connection failed to start', { connection: entry.id, error: errMessage(e) }));
  }

  /** @param {string} id */
  async _closeConnection(id) {
    const entry = this.connections.get(id);
    if (!entry) return;
    this.connections.delete(id);
    try {
      if (entry.conn && entry.conn.stop) await entry.conn.stop();
    } catch (e) {
      this.log.warn('connection stop failed', { connection: id, error: errMessage(e) });
    }
  }

  /** @param {any} entry @param {string} integId @param {{filter: string, qos: number}[]} subs */
  async _subscribe(entry, integId, subs) {
    entry.subsBy.set(integId, new Set(subs.map((s) => s.filter)));
    if (subs.length) await entry.conn.subscribe(subs);
  }

  /** @param {any} entry @param {string} integId @param {string[]} filters */
  async _unsubscribe(entry, integId, filters) {
    entry.subsBy.delete(integId);
    const stillUsed = new Set();
    for (const s of entry.subsBy.values()) for (const f of s) stillUsed.add(f);
    const drop = filters.filter((f) => !stillUsed.has(f));
    if (drop.length && entry.conn.unsubscribe && this.connections.get(entry.id) === entry) await entry.conn.unsubscribe(drop);
  }

  // ------------------------------------------------------------------ queries

  /**
   * The host integration that owns a point from a driver request: by the `integration` attribute
   * on the app layer (splitAttrs or attrs), else by the uuids each router has ingested.
   * @param {any} point hpl Point protojson
   */
  integrationForPoint(point) {
    if (!point) return null;
    const { appLayerAttrs } = require('./integration');
    const hosts = [...this.integrations.values()].filter((i) => i.role === 'host');
    const attrs = appLayerAttrs(point, (hosts[0] && hosts[0].appLayer) || 'mqtt');
    if (attrs.integration) {
      const byAttr = this.integrations.get(attrs.integration);
      if (byAttr && byAttr.role === 'host') return byAttr;
    }
    return hosts.find((i) => i.ownsPoint(point.uuid)) || null;
  }

  status() {
    const integrations = [...this.integrations.values()].map((i) => {
      const st = i.status();
      const rc = (st.router && st.router.counters) || {};
      const ec = (st.exporter && st.exporter.counters) || {};
      const lastOut = i.recent.toArray().filter((m) => m.dir === 'out' && m.status === 'ok').pop();
      return Object.assign(st, {
        enabled: true,
        points: st.exporter ? st.exporter.points : st.router ? st.router.knownPoints : 0,
        lastPublish: lastOut ? lastOut.ts : null,
        errors: (rc.errors || 0) + (ec.errors || 0) + (ec.invalid || 0),
      });
    });
    for (const [id, f] of this.failed) {
      integrations.push({ id, name: f.config.name || id, enabled: f.config.enabled !== false, role: f.config.role, protocol: f.config.protocol, connection: f.config.connection, state: 'error', error: f.error, code: f.code, points: 0, lastPublish: null, errors: 1 });
    }
    const connections = [...this.connections.values()].map((e) => {
      let stats = null;
      try {
        stats = e.conn && e.conn.stats ? e.conn.stats() : null;
      } catch {
        stats = null;
      }
      const s = stats || {};
      return {
        id: e.id,
        provider: e.profile.provider || 'generic',
        state: s.state || e.status.state,
        since: e.status.since || s.connectedAt || null,
        reason: e.status.reason,
        sent: s.sent || 0,
        received: s.received || 0,
        errors: s.errors || 0,
        lastError: s.lastError || null,
        credentialExpiresAt: e.status.credentialExpiresAt || s.credentialExpiresAt || null,
        profile: e.profileId,
        integrations: [...this.integrations.values()].filter((i) => this.connKeyOf.get(i.id) === e.id).map((i) => i.id),
        locks: (e.resolved && e.resolved.locks) || [],
      };
    });
    return { engine: this.health(), integrations, connections, configErrors: this.configErrors };
  }

  /**
   * Recent in/out messages: {ts, dir, topic, bytes, integration, route, status, error?}.
   * @param {string} [id] @param {number} [limit]
   */
  recentMessages(id, limit = 100) {
    const all = [];
    for (const integ of this.integrations.values()) {
      if (id && integ.id !== id) continue;
      for (const m of integ.recentMessages(limit)) {
        const d = m.detail || {};
        all.push({ ts: m.ts, dir: m.dir, topic: m.topic, bytes: d.bytes, integration: integ.id, route: m.route, status: m.status, error: d.error, detail: m.detail });
      }
    }
    return all.sort((a, b) => a.ts - b.ts).slice(-limit);
  }

  /**
   * Writeback audit entries from every behavior exposing audit().
   * @param {number} [limit]
   */
  audit(limit = 200) {
    const out = [];
    for (const integ of this.integrations.values()) {
      for (const b of integ.behaviorInstances) {
        if (typeof b.instance.audit !== 'function') continue;
        try {
          for (const e of b.instance.audit() || []) out.push(Object.assign({ integration: integ.id }, e));
        } catch { /* ignore */ }
      }
    }
    return out.sort((a, b) => (a.ts || 0) - (b.ts || 0)).slice(-limit);
  }

  /**
   * Clear pinned external names (all, or the given uuids) through the running integration.
   * @param {string} id @param {string[]} [uuids]
   */
  async resetPinned(id, uuids) {
    const integ = this.integrations.get(id);
    if (!integ || integ.state !== 'running') throw codedError('E_NOT_FOUND', `integration ${id} is not running`);
    const pinner = integ.behaviorInstances.find((b) => typeof b.instance.reset === 'function' && typeof b.instance.pinName === 'function');
    if (!pinner) throw codedError('E_BEHAVIOR', `integration ${id} has no pinned_names behavior`);
    const list = Array.isArray(uuids) && uuids.length ? uuids : [undefined];
    for (const u of list) await pinner.instance.reset(u);
    if (integ.exporter) await integ.exporter.recompute();
    return { ok: true, integration: id, reset: Array.isArray(uuids) && uuids.length ? uuids : 'all' };
  }

  /**
   * Preview a running integration, or a temporary offline instance when it is not running.
   * @param {string} id
   * @param {{device?: string, group?: string, route?: string, inbound?: any}} [opts]
   */
  async preview(id, opts = {}) {
    const running = this.integrations.get(id);
    if (running && running.state === 'running') return running.preview(opts);
    const cfg = this._readJsonDir(path.join(this.root, 'local', 'integrations')).get(id);
    if (!cfg) throw codedError('E_NOT_FOUND', `unknown integration ${id}`);
    const profile = cfg.connection ? this._readJsonDir(path.join(this.root, 'local', 'connections')).get(cfg.connection) : null;
    const tmp = new Integration({
      config: Object.assign({}, cfg, { id: cfg.id }),
      protocol: this._protocol(cfg.protocol),
      nf: this.nf,
      log: this.log,
      clock: this.clock,
      root: this.root,
      deps: this.deps,
      registry: this.registry,
      profile,
      offline: true,
      site: this.site,
    });
    await tmp.start();
    try {
      const r = await tmp.preview(opts);
      r.offline = true;
      return r;
    } finally {
      await tmp.stop().catch(() => {});
    }
  }

  /**
   * @param {{connection?: string, profile?: any, timeoutMs?: number}} body
   */
  async testConnection(body = {}) {
    const dir = path.join(this.root, 'local', 'connections');
    let profile = body.profile;
    if (!profile && body.connection) profile = this._readJsonDir(dir).get(body.connection);
    if (!profile) throw codedError('E_NOT_FOUND', 'connection profile not found');
    const integration = [...this._readJsonDir(path.join(this.root, 'local', 'integrations')).values()].find((c) => c.connection === profile.id && c.enabled !== false);
    const entry = [...this.connections.values()].find((e) => e.profileId === profile.id);
    const { runTestConnection } = require('./test-connection');
    return runTestConnection({ connection: this.deps.connection, profile, secrets: this.secrets, site: this.site, integration, live: entry ? entry.status : null, testTopic: body.testTopic, timeoutMs: body.timeoutMs });
  }

}

/**
 * lib/connection's file secrets when available (the format resolveConnection expects), else ours.
 * @param {any} deps @param {string} dir
 */
function defaultSecrets(deps, dir) {
  try {
    const C = deps.connection;
    if (C && typeof C.createFileSecrets === 'function') return C.createFileSecrets(dir);
  } catch { /* fall through */ }
  return new FileSecrets({ dir });
}

module.exports = { Engine };
