'use strict';
/**
 * One running integration: protocol role + connection + behaviors + router + exporter.
 * See docs/internals.md §7 (behavior api) and §8.
 */
const path = require('path');
const { Router } = require('./router');
const { Exporter, renderTopic } = require('./exporter');
const { Bus } = require('./bus');
const { JsonStore } = require('./store');
const { Ring } = require('./ring');
const { renderBehaviorOptions } = require('./behavior-options');
const { compileRole, subscriptionsFor, checkConstraints, definitionOf } = require('./compile');
const { resolveDeps, makeValidator } = require('./deps');
const { applyWritePolicy, checkWritePolicy, publishHostWrites } = require('./writes');
const { templatesToOverrides } = require('../mapping/templates');
const { applyParams, childLog, nullLog, systemClock, errMessage, codedError, isPlainObject, hashOf, stableStringify } = require('./util');

/** Namespace for point uuids when a protocol declares no identity.uuid. */
const DEFAULT_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

const HOOK_TIMEOUT_MS = 30000;

/** The app layer from app.json; its driver.url points at the engine's driver server. */
const APP_LAYER = 'mqtt';

class Integration {
  /**
   * @param {object} opts
   * @param {any} opts.config        integration file contents
   * @param {any} opts.protocol      CompiledProtocol from the registry (or a raw definition)
   * @param {any} [opts.connection]  MqttConnection-like (shared); omit for offline (preview/fixtures)
   * @param {any} [opts.profile]     connection profile (for constraints and conn context)
   * @param {any} [opts.resolved]    resolved connection (mqttOptions etc.)
   * @param {any} opts.nf
   * @param {any} [opts.log]
   * @param {any} [opts.clock]
   * @param {string} [opts.root]     app root; state goes to <root>/local/state/<id>.json
   * @param {any} [opts.deps]        dependency overrides (see deps.js)
   * @param {any} [opts.store]       a store instance (fixtures)
   * @param {boolean} [opts.offline] no connection: never subscribe/publish for real
   * @param {(f: {filter: string, qos: number}[]) => Promise<void>} [opts.subscribe]   shared-connection refcounting hooks
   * @param {(f: string[]) => Promise<void>} [opts.unsubscribe]
   * @param {string} [opts.appLayer]  the app layer holding ingested points (app.json layer; default "mqtt")
   * @param {Record<string, any>} [opts.site]
   * @param {any} [opts.registry]    ProtocolRegistry, used to resolve `extends` introduced by overrides
   */
  constructor(opts) {
    this.config = opts.config;
    this.id = String(opts.config.id);
    this.integration = { id: this.id, name: opts.config.name || this.id, role: opts.config.role };
    this.protocolRef = opts.protocol;
    this.connection = opts.connection || null;
    this.profile = opts.profile || null;
    this.resolved = opts.resolved || null;
    this.nf = opts.nf;
    this.clock = opts.clock || systemClock;
    this.log = childLog(opts.log || nullLog, { integration: this.id });
    this.root = opts.root || process.cwd();
    this.deps = opts.deps && opts.deps.overrides ? opts.deps : resolveDeps(opts.deps || {});
    this.offline = !!opts.offline || !this.connection;
    this._subscribeHook = opts.subscribe;
    this._unsubscribeHook = opts.unsubscribe;
    this.appLayer = opts.appLayer || APP_LAYER;
    this.site = opts.site || {};
    this.registry = opts.registry || null;
    this.store = opts.store || new JsonStore({ file: this.offline ? null : path.join(this.root, 'local', 'state', `${safeName(this.id)}.json`), clock: this.clock, log: this.log });
    this.bus = new Bus(this.log);
    this.recent = new Ring(200);
    this.state = 'stopped';
    this.error = null;
    this.issues = [];
    this.connected = false;
    this.behaviorInstances = [];
    /** @type {Record<string, Function>} behaviors' functions(), shared by every compile */
    this.behaviorFunctions = {};
    this.subscriptions = [];
    this.writeLast = new Map();
    this.commandCache = new Map();
    this._valueCache = new Map();
    this._validators = new Map();
    this._echo = new Map();
    this._listeners = [];
    this._published = [];
    this.session = { started: this.clock.now(), epoch: 0 };
    this.defaultNamespace = DEFAULT_NAMESPACE;
    this.recentSize = 200;
  }

  get role() {
    return this.config.role;
  }

  /** Hash of everything that requires a restart when it changes. */
  static fingerprint(config, profile, protocol) {
    let proto = null;
    try {
      proto = hashOf(definitionOf(protocol));
    } catch {
      proto = null;
    }
    return hashOf({ config, profile, proto });
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    if (this.state === 'running' || this.state === 'starting') return;
    this.state = 'starting';
    this.error = null;
    try {
      await this._start();
      this.state = 'running';
    } catch (e) {
      this.state = 'error';
      this.error = errMessage(e);
      this.log.error('integration failed to start', { error: this.error, code: /** @type {any} */ (e).code });
      await this._teardown().catch(() => {});
      throw e;
    }
  }

  async _start() {
    const cfg = this.config;
    if (cfg.role !== 'host' && cfg.role !== 'edge') throw codedError('E_CONFIG', `role must be host or edge, got ${cfg.role}`);
    let def = definitionOf(this.protocolRef);
    // The mapping's message templates (templates tab) first, then hand-written overrides, which win.
    const tpl = templatesToOverrides(cfg.mapping && cfg.mapping.templates, def, cfg.role);
    if (tpl.errors.length) throw codedError('E_MAPPING', tpl.errors.join('; '), { errors: tpl.errors });
    if (tpl.overrides) def = this.deps.merge(def, tpl.overrides);
    this.templateRoutes = tpl.applied;
    if (isPlainObject(cfg.overrides) && Object.keys(cfg.overrides).length) {
      def = this.deps.merge(def, cfg.overrides);
      const reg = this.registry;
      if (reg && typeof reg.resolve === 'function' && def.extends) def = reg.resolve(def);
    }
    this.definition = def;
    if (!def.roles || !def.roles[cfg.role]) throw codedError('E_PROTOCOL', `protocol ${def.metadata && def.metadata.id} has no ${cfg.role} role`);
    const { params, errors } = applyParams(def.parameters, cfg.params, cfg.role);
    if (errors.length) throw codedError('E_PARAMS', errors.join('; '), { errors });
    this.params = params;
    this.conn = {
      id: (this.profile && this.profile.id) || cfg.connection || null,
      clientId: (this.resolved && this.resolved.mqttOptions && this.resolved.mqttOptions.clientId) || (this.profile && this.profile.clientId) || null,
      provider: (this.profile && this.profile.provider) || 'generic',
    };
    this.publishDefaults = (this.profile && this.profile.publish) || {};
    await this.store.load();

    this.api = this._makeApi();
    // Behaviors read the (merged) definition at create time.
    this.api.protocol = Object.assign({}, typeof this.protocolRef === 'object' ? this.protocolRef : {}, { definition: def, roles: def.roles, writePolicy: def.writePolicy, functions: def.functions || {} });

    // Behaviors first: their functions() feed the compiler.
    const behaviorDefs = def.roles[cfg.role].behaviors || {};
    const registry = this.deps.behaviors;
    for (const [name, optsRaw] of Object.entries(behaviorDefs)) {
      if (optsRaw === false) continue;
      let mod;
      try {
        mod = registry.get(name);
      } catch (e) {
        throw codedError('E_BEHAVIOR', `behavior ${name}: ${errMessage(e)}`);
      }
      if (Array.isArray(mod.roles) && !mod.roles.includes(cfg.role)) throw codedError('E_BEHAVIOR', `behavior ${name} does not support role ${cfg.role}`);
      let options = isPlainObject(optsRaw) ? optsRaw : {};
      try {
        options = await renderBehaviorOptions(options, {
          ctx: { params: this.params, integration: this.integration, conn: this.conn, site: this.site, now: this.clock.now() },
          compile: (v) => this.deps.template.compileValue(v, { functions: def.functions || {}, path: `roles.${cfg.role}.behaviors.${name}` }),
          parameters: def.parameters,
        });
      } catch (e) {
        throw codedError('E_BEHAVIOR', `behavior ${name}: option template: ${errMessage(e)}`);
      }
      if (name === 'pinned_names' && isPlainObject(cfg.pinned) && Object.keys(cfg.pinned).length) {
        options = Object.assign({}, options, { pinned: Object.assign({}, options.pinned || {}, cfg.pinned) });
      }
      const instance = await mod.create(options, this.api);
      this.behaviorInstances.push({ name, module: mod, instance: instance || {}, options });
      if (name === 'scheduler') this.api.scheduler = instance;
    }
    const functions = this.behaviorFunctions;
    for (const b of this.behaviorInstances) {
      if (typeof b.instance.functions === 'function') Object.assign(functions, (await b.instance.functions()) || {});
    }

    this.compiled = await compileRole({ definition: def, role: cfg.role, deps: this.deps, baseCtx: { params: this.params, integration: this.integration, conn: this.conn, site: this.site }, functions });
    this.api.protocol.compiled = this.compiled;

    const violations = checkConstraints(def.connection, this.profile, this.compiled, this.resolved && this.resolved.constraints);
    if (violations.length && this.profile) throw codedError('E_CONSTRAINT', `connection violates protocol constraints: ${violations.join('; ')}`, { violations });

    // All host-role points live on the single app layer declared in app.json (it carries the
    // driver URL; layers cannot be patched at runtime without restarting the app's runtimes).
    // The protocol's identity.layer is kept as the `protocolLayer` attribute.
    this.defaultLayer = this.appLayer;
    this.protocolLayer = (this.compiled.identity && this.compiled.identity.layer) || null;
    this.router = new Router(this);
    if (this.router.restore() && cfg.role === 'host' && !this.offline) await this._seedValues();
    this.exporter = new Exporter(this);
    this.api.exporter = {
      routes: () => this.compiled.outbound.map((r) => ({ name: r.name, triggers: r.triggers.slice(), group: r.group })),
      groups: (routeName) => [...this.exporter.groupsFor(this.exporter.route(routeName)).values()],
      points: () => this.exporter.pointList(),
      point: (uuid) => this.exporter.views.get(uuid) || null,
      resolve: (target, device) => this.exporter.resolve(target, device),
      markPublished: (routeName, points) => this.exporter.markPublished(routeName, points),
    };
    this.api.markPublished = (routeName, points) => this.exporter.markPublished(routeName, points);

    // Connection wiring (before behaviors start so start() can publish once connected).
    if (this.connection && !this.offline) {
      this._on(this.connection, 'message', (topic, payload, packet) => {
        if (this.state !== 'running' && this.state !== 'starting') return;
        this.router.handle(topic, payload, packet).catch((e) => this.log.error('router failed', { error: errMessage(e) }));
      });
      // 'disconnect' arrives before the status change; a proactive credential refresh (kind
      // 'refresh') is a clean DISCONNECT with no Will, so behaviors' release policies don't run.
      this._on(this.connection, 'disconnect', (d) => this._onDisconnectEvent(d || {}));
      this._on(this.connection, 'status', (s) => { this._statusTask = this._onStatus(s); return this._statusTask; });
      // The Will must be final before each CONNECT (Sparkplug: the NBIRTH's bdSeq must match it).
      // With a pre-connect hook the connection awaits every willMessage before building CONNECT.
      if (typeof this.connection.beforeConnect === 'function') this._offBeforeConnect = this.connection.beforeConnect(() => this._refreshWill());
      else await this._refreshWill();
    }

    await this.callBehaviors('start');

    if (this.compiled.outbound.length || cfg.role === 'edge') {
      await this.exporter.start();
      // The snapshot is now loaded: let group-tracking behaviors (scheduler) pick up the groups.
      for (const b of this.behaviorInstances) {
        if (typeof b.instance.refreshGroups === 'function') {
          try { await b.instance.refreshGroups(); } catch (e) { this.log.warn('refreshGroups failed', { behavior: b.name, error: errMessage(e) }); }
        }
      }
    }

    if (cfg.role === 'host' && (cfg.writeSource || 'driver') === 'actions' && !this.offline && !cfg.readOnly) {
      const { ActionsFollower } = require('./actions-follower');
      this.follower = new ActionsFollower(this);
      this.follower.start();
    }

    if (this.connection && !this.offline) {
      const st = this.connection.stats ? this.connection.stats() : null;
      if (st && st.state === 'connected') {
        // Joining a connection that is already up: a Will we need is not in its CONNECT yet, so
        // reconnect once (status events then run _onConnected); otherwise start at once.
        if (this.setsWill() && typeof this.connection.reconnect === 'function') {
          if (!this._offBeforeConnect) await this._refreshWill();
          await this.connection.reconnect(`apply Will of ${this.id}`);
          if (this._statusTask) await this._statusTask;
        } else await this._onConnected();
      }
    }
  }

  /** True when a behavior contributes to the MQTT Will. */
  setsWill() {
    return this.behaviorInstances.some((b) => typeof b.instance.willMessage === 'function');
  }

  /** Seed /driver/read values from NF for points ingested by a previous run (best effort). */
  async _seedValues() {
    const uuids = [...this.router.pointsByUuid.keys()];
    try {
      for (let i = 0; i < uuids.length; i += 500) {
        const latest = (await this.nf.points.latest(uuids.slice(i, i + 500))) || {};
        for (const [u, l] of Object.entries(latest)) {
          if (l && l.value !== undefined && l.value !== null && !this.router.lastValue.has(u)) this.router.lastValue.set(u, { value: l.value, ts: Number(l.ts) || this.clock.now() });
        }
      }
    } catch (e) {
      this.log.warn('could not seed current values', { error: errMessage(e) });
    }
  }

  /** @param {any} emitter @param {string} ev @param {Function} fn */
  _on(emitter, ev, fn) {
    emitter.on(ev, fn);
    this._listeners.push([emitter, ev, fn]);
  }

  async _onStatus(s) {
    if (!s) return;
    if (s.state === 'connected') {
      if (!this.connected) await this._onConnected();
    } else {
      if (this.connected) {
        this.connected = false;
        await this.callBehaviors('onDisconnect', s.reason || s.state);
      }
      if (!this._offBeforeConnect && (s.state === 'connecting' || s.state === 'reconnecting')) await this._refreshWill();
    }
  }

  /** @param {{reason?: string, kind?: string}} d */
  async _onDisconnectEvent(d) {
    if (!this.connected) return;
    this.connected = false;
    if (d.kind === 'refresh') return;
    await this.callBehaviors('onDisconnect', d.reason || d.kind || 'disconnected');
  }

  async _onConnected() {
    this.connected = true;
    try {
      await this._subscribeAll();
    } catch (e) {
      this.log.warn('subscribe failed', { error: errMessage(e) });
    }
    await this.callBehaviors('onConnect');
    if (this.exporter) await this.exporter.onConnect();
  }

  async _subscribeAll() {
    // readOnly = no writes into NF: write/config/command routes are not subscribed; ingest
    // (host data routes) still is.
    const subs = subscriptionsFor(this.compiled, this.deps, { readOnly: !!this.config.readOnly });
    this.subscriptions = subs;
    if (!subs.length) return;
    if (this._subscribeHook) await this._subscribeHook(subs);
    else await this.connection.subscribe(subs);
  }

  async _refreshWill() {
    let will;
    for (const b of this.behaviorInstances) {
      if (typeof b.instance.willMessage === 'function') {
        try {
          const w = await b.instance.willMessage(will);
          if (w !== undefined) will = w;
        } catch (e) {
          this.log.warn('willMessage failed', { behavior: b.name, error: errMessage(e) });
        }
      }
    }
    if (will && this.connection && typeof this.connection.setWill === 'function') this.connection.setWill(normalizeWill(will, this));
  }

  async stop() {
    if (this.state === 'stopped') return;
    this.state = 'stopping';
    try {
      if (this.exporter && this.connected) await this.exporter.onStopping();
      await this.callBehaviors('stop');
    } finally {
      await this._teardown();
      this.state = 'stopped';
    }
  }

  async _teardown() {
    if (this.follower) { this.follower.stop(); this.follower = null; }
    if (this.exporter) await this.exporter.stop();
    if (this.subscriptions.length && this.connection && !this.offline) {
      const filters = this.subscriptions.map((s) => s.filter);
      try {
        if (this._unsubscribeHook) await this._unsubscribeHook(filters);
        else if (this.connection.unsubscribe) await this.connection.unsubscribe(filters);
      } catch (e) {
        this.log.warn('unsubscribe failed', { error: errMessage(e) });
      }
    }
    this.subscriptions = [];
    if (this._offBeforeConnect) { this._offBeforeConnect(); this._offBeforeConnect = null; }
    for (const [em, ev, fn] of this._listeners) (em.off || em.removeListener).call(em, ev, fn);
    this._listeners = [];
    for (const w of this._echo.values()) for (const x of w) { this.clock.clearTimeout(x.timer); x.reject(codedError('E_STOPPED', 'integration stopped')); }
    this._echo.clear();
    this.connected = false;
    this.bus.clear();
    await this.store.close().catch((e) => this.log.warn('state flush failed', { error: errMessage(e) }));
  }

  // ------------------------------------------------------------------ behaviors

  /**
   * Call a hook on every behavior in definition order. Errors are isolated and logged.
   * @param {string} hook @param {...any} args
   * @returns {Promise<any[]>}
   */
  async callBehaviors(hook, ...args) {
    const out = [];
    for (const b of this.behaviorInstances) {
      const fn = b.instance && b.instance[hook];
      if (typeof fn !== 'function') continue;
      try {
        out.push(await withSoftTimeout(fn.apply(b.instance, args), HOOK_TIMEOUT_MS, `${b.name}.${hook}`));
      } catch (e) {
        this.log.warn('behavior hook failed', { behavior: b.name, hook, error: errMessage(e) });
        this.issues.push({ kind: 'behavior', behavior: b.name, hook, message: errMessage(e), ts: this.clock.now() });
        if (this.issues.length > 100) this.issues.splice(0, this.issues.length - 100);
        if (hook === 'start') throw e;
      }
    }
    return out;
  }

  /** Base template context (format §5.3) plus behavior vars(). */
  async baseContext() {
    const ctx = {
      params: this.params,
      integration: this.integration,
      conn: this.conn,
      now: this.clock.now(),
      session: Object.assign({}, this.session),
      site: this.site,
    };
    for (const b of this.behaviorInstances) {
      if (typeof b.instance.vars === 'function') {
        try {
          const v = await b.instance.vars();
          if (isPlainObject(v)) Object.assign(ctx, v);
        } catch (e) {
          this.log.warn('behavior vars failed', { behavior: b.name, error: errMessage(e) });
        }
      }
    }
    return ctx;
  }

  _makeApi() {
    const self = this;
    return {
      // Template context `integration` is {id, name, role}; behaviors also get the policy switches.
      integration: Object.assign({}, this.integration, { writePolicy: this.config.writePolicy || {}, readOnly: !!this.config.readOnly }),
      get params() { return self.params; },
      protocol: null,
      log: this.log,
      clock: this.clock,
      store: this.store,
      nf: this.nf,
      connection: this.connection,
      scheduler: null,
      exporter: null,
      config: this.config,
      /** lib/template bound to this definition's `functions:` macros and the behaviors' functions(). */
      get template() { return self.templateApi(); },
      /** Outbound routes {name, trigger, triggers, group, schedule}; available before compile (from the definition). */
      routes: () => {
        if (self.compiled) return self.compiled.outbound.map((r) => Object.assign({}, r.def, { name: r.name, triggers: r.triggers.slice() }));
        const rd = self.definition && self.definition.roles && self.definition.roles[self.role];
        return ((rd && rd.outbound) || []).map((r, i) => Object.assign({}, r, { name: r.name || `outbound${i}`, triggers: [].concat(r.trigger || ['interval']) }));
      },
      /** Current groups of a route: [{key, device, asset, points}]. */
      groups: (routeName) => (self.exporter ? [...self.exporter.groupsFor(self.exporter.route(routeName)).values()] : []),
      resolvePoint: (target, device) => self.resolveTarget(target, device),
      publish: (routeName, opts) => self.exporter.publishRoute(routeName, opts || {}),
      publishRaw: (m) => self.publishRaw(m),
      emit: (name, data) => self.bus.emit(name, data),
      on: (name, fn) => self.bus.on(name, fn),
      setWill: (w) => { if (self.connection && self.connection.setWill) self.connection.setWill(normalizeWill(w, self)); },
      session: this.session,
      render: (routeName, input) => self.exporter.render(self.exporter.route(routeName), input || {}, { dryRun: true }),
    };
  }

  // ------------------------------------------------------------------ publishing

  /**
   * Low-level publish; every outbound message goes through here.
   * @param {string} topic @param {Buffer} buf @param {any} opts @param {{route?: string, payload?: any}} [meta]
   */
  async publish(topic, buf, opts, meta = {}) {
    if (this.config.enabledOutbound === false) throw codedError('E_DISABLED', 'outbound disabled');
    const rec = { topic, payload: meta.payload, route: meta.route, qos: opts && opts.qos, retain: opts && opts.retain, ts: this.clock.now() };
    this._published.push(rec);
    if (this._published.length > 50) this._published.shift();
    this.bus.emit('$published', rec);
    if (this.offline) return;
    await this.connection.publish(topic, buf, cleanOpts(opts));
  }

  /**
   * lib/template with compileValue/compileTemplate pre-bound to the definition's macros and the
   * behaviors' extra functions (filled in once every behavior is created). Caller options win.
   */
  templateApi() {
    if (this._templateApi) return this._templateApi;
    const T = this.deps.template;
    const self = this;
    const bind = (fn) => (v, o) => fn.call(T, v, Object.assign({ functions: (self.definition && self.definition.functions) || {}, extraFunctions: self.behaviorFunctions }, o || {}));
    this._templateApi = Object.assign({}, T, { compileValue: bind(T.compileValue), compileTemplate: bind(T.compileTemplate) });
    return this._templateApi;
  }

  /**
   * Publish a message that is not an outbound route (behaviors: births, documents, STATE, …).
   * `validate` runs the definition's validation rules on a tree payload: a route name selects rules
   * whose `routes` list it plus rules without `routes`; true = every rule; an array of names = rules
   * listing any of them. The integration's `validate: warn|drop|off` applies.
   * @param {{topic: string, payload: any, codec?: string, qos?: number, retain?: boolean, properties?: any, route?: string, validate?: string|boolean|string[]}} m
   * @returns {Promise<{published: boolean, issues: any[]}>}
   */
  async publishRaw(m) {
    let buf = m.payload;
    let tree = m.payload;
    if (!Buffer.isBuffer(buf)) {
      const c = this.compiled.codecFor(m.codec);
      buf = c.codec.encode(m.payload, { topic: m.topic });
    } else tree = undefined;
    const route = m.route || '$raw';
    let issues = [];
    const mode = this.config.validate || 'warn';
    if (m.validate !== undefined && m.validate !== false && mode !== 'off' && tree !== undefined) {
      const names = m.validate === true ? null : [].concat(m.validate);
      const rules = (this.compiled.validation || []).filter((r) => !names || !r.routes || r.routes.some((n) => names.includes(n)));
      if (rules.length) {
        try {
          issues = (await this.validatorFor(rules).check(tree, { route: names && names.length === 1 ? names[0] : undefined, topic: m.topic, bytes: buf.length, integration: this.integration, state: this.exporter ? this.exporter.validationState : {} })) || [];
        } catch (e) {
          issues = [{ rule: 'engine', path: '$', message: `validation failed to run: ${errMessage(e)}` }];
        }
      }
      if (issues.some((i) => (i.severity || 'error') === 'error')) {
        this.log.warn('payload failed validation', { route, topic: m.topic, issues });
        if (mode === 'drop') {
          this.recordOut({ topic: m.topic, route, status: 'dropped', detail: { issues, bytes: buf.length } });
          return { published: false, issues };
        }
      }
    }
    await this.publish(m.topic, buf, { qos: m.qos, retain: m.retain, properties: m.properties }, { route, payload: tree });
    this.recordOut({ topic: m.topic, route, status: 'ok', detail: { bytes: buf.length } });
    return { published: true, issues };
  }

  /**
   * Hand a message whose publish failed to a capturing behavior (store_and_forward).
   * @param {any} m @returns {Promise<boolean>} true when captured
   */
  async captureFailed(m) {
    for (const b of this.behaviorInstances) {
      if (typeof b.instance.capture !== 'function') continue;
      try {
        if ((await b.instance.capture(m)) !== false) return true;
      } catch (e) {
        this.log.warn('capture failed', { behavior: b.name, error: errMessage(e) });
      }
    }
    return false;
  }

  /** @param {{topic: string, route?: string, status: string, detail?: any}} e */
  recordOut(e) {
    this.recent.push(Object.assign({ ts: this.clock.now(), dir: 'out' }, e));
  }

  /** @param {any} compiled @param {any} ctx */
  renderTopic(compiled, ctx) {
    return renderTopic(this.deps, compiled, ctx);
  }

  /** Compile (and cache) an ad-hoc template string, e.g. write-policy expressions. @param {string} s */
  compiledValue(s) {
    if (!this._valueCache.has(s)) this._valueCache.set(s, this.compiled.compileValue(s, 'writePolicy'));
    return this._valueCache.get(s);
  }

  /** @param {any[]} rules */
  validatorFor(rules) {
    const key = stableStringify(rules);
    if (!this._validators.has(key)) this._validators.set(key, makeValidator(this.deps.rules, rules));
    return this._validators.get(key);
  }

  // ------------------------------------------------------------------ writes

  /** @param {string} target @param {string} [device] */
  resolveTarget(target, device) {
    return this.exporter ? this.exporter.resolve(target, device) : null;
  }

  /**
   * Dry run of the write policy for one inbound write record: the behavior that handles writes
   * (writeback) when there is one, else the engine's defaults.
   * @param {any} w
   */
  async previewWrite(w) {
    if (this.config.readOnly) return { refused: 'integration is read-only' };
    const b = this.behaviorInstances.find((x) => x.instance && typeof x.instance.previewWrite === 'function');
    if (b) return b.instance.previewWrite(w, {});
    return checkWritePolicy(this, w, {});
  }

  /**
   * Edge: inbound writes from MQTT. Behaviors first (writeback), else the policy defaults.
   * @param {any[]} writes @param {any} ctx
   */
  async handleInboundWrites(writes, ctx) {
    if (this.config.readOnly) return writes.map((w) => ({ uuid: w.uuid, message: 'integration is read-only' }));
    const wctx = Object.assign({}, ctx, { source: 'mqtt' });
    for (const r of await this.callBehaviors('onWrites', writes, wctx)) {
      if (r && r.handled) return r.errors || [];
    }
    return applyWritePolicy(this, writes, wctx);
  }

  /**
   * Host: NF command-service writes to ingested points (driver server or actions follower).
   * @param {{uuid: string, value: any, priority?: number, point?: any, command?: any, relinquish?: boolean}[]} items
   * @param {{source?: string}} [opts]
   * @returns {Promise<{uuid: string, message: string}[]>}
   */
  async handleDriverWrites(items, opts = {}) {
    if (this.state !== 'running') return items.map((i) => ({ uuid: i.uuid, message: `integration ${this.id} is ${this.state}` }));
    if (this.config.readOnly) return items.map((i) => ({ uuid: i.uuid, message: 'integration is read-only' }));
    const writes = items.map((i) => {
      const known = this.router ? this.router.pointsByUuid.get(i.uuid) : null;
      const hp = i.point || {};
      const point = {
        uuid: i.uuid,
        name: hp.name || (known && known.name),
        layer: this.defaultLayer,
        attrs: Object.assign({}, known ? known.attrs : {}, appLayerAttrs(hp, this.appLayer)),
        units: (known && known.units) || null,
        parentName: hp.parentName || (known && known.parentName),
        writable: true,
        asset: {},
        map: {},
      };
      return { point, uuid: i.uuid, value: i.value, priority: i.priority, relinquish: !!i.relinquish || i.value === null || i.value === undefined, command: i.command || {} };
    });
    const ctx = Object.assign(await this.baseContext(), { source: opts.source || 'driver' });
    let errors = null;
    for (const r of await this.callBehaviors('onWrites', writes, ctx)) {
      if (r && r.handled) { errors = r.errors || []; break; }
    }
    if (!errors) errors = await publishHostWrites(this, writes);
    await this._recordWrittenValues(writes, errors);
    return errors;
  }

  /**
   * A driver write does not update the point's value in NF; after a confirmed write the app writes
   * it itself (unless an echo already ingested the same value). Keeps /driver/read truthful, which
   * the command service relies on to revert on Clear/Cancel.
   * @param {any[]} writes @param {{uuid: string}[]} errors
   */
  async _recordWrittenValues(writes, errors) {
    const failed = new Set(errors.map((e) => e.uuid));
    const now = this.clock.now();
    const data = [];
    for (const w of writes) {
      if (failed.has(w.uuid) || w.value === undefined || w.value === null) continue;
      const last = this.router && this.router.lastValue.get(w.uuid);
      if (last && last.value === w.value && last.ts >= now - 1000) continue;
      if (this.router) this.router.lastValue.set(w.uuid, { value: w.value, ts: now });
      data.push({ uuid: w.uuid, layer: this.defaultLayer, values: [{ ts: now, value: w.value }], errors: [] });
    }
    if (!data.length) return;
    try {
      await this.nf.points.writeData(data);
    } catch (e) {
      this.log.warn('could not record written values', { error: errMessage(e) });
    }
  }

  /**
   * Current value for /driver/read (the command service reads before the first write of a
   * command and writes that value back on Clear/Cancel).
   * @param {string} uuid
   * @returns {{value: any, ts: number}|null}
   */
  currentValue(uuid) {
    return (this.router && this.router.lastValue.get(uuid)) || null;
  }

  /** @param {string} uuid */
  ownsPoint(uuid) {
    return !!(this.router && this.router.pointsByUuid.has(uuid));
  }

  /**
   * Wait until an ingested value for uuid equals value (confirm: echo).
   * @param {string} uuid @param {any} value @param {number} timeoutMs
   */
  waitForEcho(uuid, value, timeoutMs) {
    return new Promise((resolve, reject) => {
      const entry = { value, resolve, reject, timer: null };
      entry.timer = this.clock.setTimeout(() => {
        const list = this._echo.get(uuid) || [];
        this._echo.set(uuid, list.filter((x) => x !== entry));
        reject(codedError('E_CONFIRM', `write to ${uuid} not confirmed within ${timeoutMs}ms`));
      }, timeoutMs || 10000);
      if (!this._echo.has(uuid)) this._echo.set(uuid, []);
      this._echo.get(uuid).push(entry);
    });
  }

  /** Called by the router after values are written to NF. @param {any[]} points */
  noteIngested(points) {
    if (!this._echo.size) return;
    for (const p of points) {
      const list = this._echo.get(p.uuid);
      if (!list || !list.length) continue;
      const rest = [];
      for (const w of list) {
        // eslint-disable-next-line eqeqeq
        if (w.value === p.value || (w.value !== null && p.value !== null && w.value == p.value)) {
          this.clock.clearTimeout(w.timer);
          w.resolve(true);
        } else rest.push(w);
      }
      this._echo.set(p.uuid, rest);
    }
  }

  // ------------------------------------------------------------------ preview & status

  /**
   * Render outbound routes for a device/group from current values without publishing, and/or
   * dry-run an inbound message. Nothing is applied.
   * @param {{device?: string, group?: string, route?: string, inbound?: {topic: string, payload?: any, payload_b64?: string}}} [opts]
   */
  async preview(opts = {}) {
    const out = { publishes: [], points: [], writes: [], events: [], stale: [], errors: [] };
    if (opts.inbound && opts.inbound.topic) {
      const buf = this.encodeInbound(opts.inbound.topic, opts.inbound, opts.route);
      const r = await this.router.handle(opts.inbound.topic, buf, {}, { dryRun: true, route: opts.inbound.route });
      out.points = r.points.map(({ t, ...p }) => p);
      out.writes = r.writes.map((w) => ({ uuid: w.uuid, target: w.target, device: w.device, value: w.value, relinquish: w.relinquish, priority: w.priority, point: w.point && { uuid: w.point.uuid, name: w.point.name, externalName: w.point.externalName } }));
      // what the write policy would do with each write (kill switch, allow/writable, priority, …)
      for (let i = 0; i < r.writes.length; i++) {
        let d;
        try { d = await this.previewWrite(r.writes[i]); } catch (e) { d = { refused: errMessage(e) }; }
        const o = out.writes[i];
        if (d.refused) o.refused = d.refused;
        if (d.priority !== undefined && (o.priority === undefined || o.priority === null)) o.priority = d.priority;
        if (d.relinquish) o.relinquish = true;
        if (d.context !== undefined) o.context = d.context;
        if (d.lifetimeMs !== undefined) o.lifetimeMs = d.lifetimeMs;
      }
      out.events = r.events;
      out.stale = r.stale;
      out.errors.push(...r.errors);
      out.matched = r.matched;
      out.matchedRoutes = r.matched;
    }
    const wantOutbound = !opts.inbound || opts.route || opts.device || opts.group;
    if (wantOutbound && this.exporter) {
      await this.exporter.refreshGroupKeys();
      const routes = this.compiled.outbound.filter((r) => !opts.route || r.name === opts.route);
      for (const route of routes) {
        try {
          const groups = [...this.exporter.groupsFor(route).values()];
          let chosen = groups;
          if (opts.group !== undefined) chosen = groups.filter((g) => g.key === opts.group);
          else if (opts.device !== undefined) chosen = groups.filter((g) => g.device === opts.device || g.key === opts.device || g.points.some((p) => p.device === opts.device));
          else chosen = groups.slice(0, 1);
          if (!chosen.length && !groups.length && !this.exporter.views.size) chosen = [{ key: this.id, device: opts.device, asset: {}, points: [] }];
          for (const g of chosen) {
            const pts = opts.device !== undefined && g.device !== opts.device ? g.points.filter((p) => p.device === opts.device) : g.points;
            const msgs = await this.exporter.render(route, { group: g, points: pts, trigger: route.triggers.find((t) => !t.startsWith('event:')) || 'interval' }, { dryRun: true });
            for (const m of msgs) out.publishes.push({ route: route.name, group: m.group, topic: m.topic, payload: m.payload, qos: m.qos, retain: m.retain, bytes: m.bytes, valid: m.valid, issues: m.issues, page: m.page });
          }
        } catch (e) {
          out.errors.push({ route: route.name, message: errMessage(e), code: /** @type {any} */ (e).code });
        }
      }
    }
    return out;
  }

  /**
   * Turn a pasted inbound payload into bytes: payload_b64 → raw; string → utf8; object → the
   * codec of the first route whose pattern matches the topic.
   * @param {string} topic @param {{payload?: any, payload_b64?: string}} inb @param {string} [routeName]
   */
  encodeInbound(topic, inb, routeName) {
    if (inb.payload_b64 !== undefined) return Buffer.from(inb.payload_b64, 'base64');
    if (Buffer.isBuffer(inb.payload)) return inb.payload;
    if (typeof inb.payload === 'string') return Buffer.from(inb.payload, 'utf8');
    let route = this.compiled.inbound.find((r) => (!routeName || r.name === routeName) && r.pattern && r.pattern.match(topic))
      || this.compiled.inbound.find((r) => r.pattern && r.pattern.match(topic));
    // No route's pattern matches the topic: encode with the named route's codec (fixtures and
    // Preview usually name one), else the definition's default. The dry run then reports matched: [].
    if (!route && routeName) route = this.compiled.inbound.find((r) => r.name === routeName);
    let codec;
    if (route) codec = route.codec.codec;
    else {
      try {
        codec = this.compiled.codecFor(undefined).codec;
      } catch (_) {
        // several codecs and nothing to choose by: say what is actually wrong
        throw Object.assign(new Error(`no inbound route matches ${topic}; ${this.inboundPatterns()}`), { code: 'E_NO_ROUTE' });
      }
    }
    return codec.encode(inb.payload === undefined ? null : inb.payload, { topic });
  }

  /** The inbound routes and their topic patterns, for error messages. */
  inboundPatterns() {
    const list = this.compiled.inbound.filter((r) => r.topic)
      .map((r) => `${r.name}: ${Array.isArray(r.topic) ? r.topic.join(' | ') : r.topic}`);
    return list.length ? `routes: ${list.join('; ')}` : 'the role has no inbound routes with a topic';
  }

  status() {
    const behaviors = {};
    for (const b of this.behaviorInstances) {
      if (typeof b.instance.status === 'function') {
        try {
          behaviors[b.name] = b.instance.status();
        } catch (e) {
          behaviors[b.name] = { error: errMessage(e) };
        }
      } else behaviors[b.name] = {};
    }
    return {
      id: this.id,
      name: this.integration.name,
      role: this.role,
      protocol: this.config.protocol,
      connection: this.config.connection,
      state: this.state,
      error: this.error,
      connected: this.connected,
      readOnly: !!this.config.readOnly,
      writeSource: this.config.writeSource || 'driver',
      layer: this.role === 'host' ? this.defaultLayer : undefined,
      subscriptions: this.subscriptions,
      router: this.router ? this.router.status() : null,
      exporter: this.exporter ? this.exporter.status() : null,
      behaviors,
      issues: this.issues.slice(-50),
    };
  }

  /** @param {number} [limit] */
  recentMessages(limit) {
    const all = [...this.recent.toArray(), ...(this.router ? this.router.recent.toArray() : [])].sort((a, b) => a.ts - b.ts);
    return limit ? all.slice(-limit) : all;
  }
}

/**
 * Attributes of the app layer from an hpl Point as the command service sends it (layer
 * "default" with splitAttrs per layer), falling back to flat attrs.
 * @param {any} hp @param {string} appLayer
 */
function appLayerAttrs(hp, appLayer) {
  const out = {};
  if (isPlainObject(hp.attrs)) Object.assign(out, hp.attrs);
  for (const la of Array.isArray(hp.splitAttrs) ? hp.splitAttrs : []) {
    if (la && la.layer === appLayer && isPlainObject(la.attrs)) Object.assign(out, la.attrs);
  }
  return out;
}

/** @param {any} w @param {Integration} integ */
function normalizeWill(w, integ) {
  if (!w) return w;
  if (w.payload !== undefined && !Buffer.isBuffer(w.payload)) {
    const c = integ.compiled ? integ.compiled.codecFor(w.codec) : null;
    return Object.assign({}, w, { payload: c ? c.codec.encode(w.payload, { topic: w.topic }) : Buffer.from(JSON.stringify(w.payload)) });
  }
  return w;
}

/** @param {any} o */
function cleanOpts(o) {
  const out = {};
  if (!o) return out;
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
}

/** @param {string} s */
function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, '_');
}

/** @template T @param {Promise<T>|T} p @param {number} ms @param {string} what @returns {Promise<T>} */
function withSoftTimeout(p, ms, what) {
  if (!p || typeof (/** @type {any} */ (p)).then !== 'function') return Promise.resolve(p);
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(codedError('E_TIMEOUT', `${what} timed out`)), ms); if (t.unref) t.unref(); }),
  ]);
}

module.exports = { Integration, DEFAULT_NAMESPACE, APP_LAYER, safeName, appLayerAttrs };
