'use strict';
/**
 * Exporter (edge role, and any role with outbound routes), format §7.
 *
 * - Initial snapshot via nf.points.query(select) + nf.points.latest, then nf.points.observe.
 * - Computes PointView.device / externalName (export.device / export.name, pinned names).
 * - Mapping join: assets ↔ devices, pointTemplates ↔ points (p.asset, p.map).
 * - Groups per route.group / export.group.
 * - Renders routes: beforeRender → when → paging (maxItems / maxBytes) → validation → encode → publish.
 * - Triggers: the scheduler behavior owns interval/cov/heartbeat; the engine owns connect,
 *   birth/death (unless a behavior claims them) and event:<name>. Without a scheduler a simple
 *   fallback publishes cov immediately and interval/heartbeat on a fixed timer.
 */
const { joinPoint } = require('../mapping/join');
const units = require('../template/units');
const { assetAllows } = require('../mapping/payload-types');
const { isPlainObject, errMessage, sameValue, codedError, toMs, stableStringify } = require('./util');

const DEFAULT_OWNERS = {
  scheduler: ['interval', 'cov', 'heartbeat'],
  birth_certificates: ['birth', 'death'],
};

class Exporter {
  /** @param {any} env the owning Integration */
  constructor(env) {
    this.env = env;
    /** @type {Map<string, any>} uuid → PointView */
    this.views = new Map();
    /** @type {Map<string, Map<string, any>>} route → uuid → last published value */
    this.lastPublished = new Map();
    /** @type {Map<string, any>} device|externalName → view */
    this.byExternal = new Map();
    this.issues = [];
    this.counters = { published: 0, bytes: 0, dropped: 0, invalid: 0, errors: 0, skipped: 0, updates: 0 };
    /** @type {Record<string, {published: number, errors: number, lastError: string|null, lastAt: number|null}>} */
    this.routeStats = {};
    this._observer = null;
    this._timers = [];
    this._covPending = new Map();
    this._started = false;
    this.validationState = {};
  }

  get routes() {
    return this.env.compiled.outbound;
  }

  /** @param {string} name */
  route(name) {
    const r = this.routes.find((x) => x.name === name);
    if (!r) throw codedError('E_ROUTE', `unknown outbound route ${name}`);
    return r;
  }

  /** Triggers claimed by behaviors (instance.triggers, or the defaults per behavior name). */
  ownedTriggers() {
    const owned = new Set();
    for (const b of this.env.behaviorInstances || []) {
      const list = Array.isArray(b.instance && b.instance.triggers) ? b.instance.triggers : DEFAULT_OWNERS[b.name] || [];
      for (const t of list) owned.add(t);
    }
    return owned;
  }

  // ------------------------------------------------------------------ point source

  /** Resolve the NF selection: integration.select overrides export.select. */
  async selection() {
    const env = this.env;
    let sel = env.config.select;
    if (sel === undefined && env.compiled.export && env.compiled.export.select) {
      sel = await env.compiled.export.select.evaluate(await env.baseContext());
    }
    if (sel === undefined || sel === null) return null;
    if (isPlainObject(sel) && ('query' in sel || 'layer' in sel || 'uuids' in sel)) return sel;
    return { query: sel };
  }

  /** Initial snapshot, then subscribe to updates. */
  async start() {
    const env = this.env;
    if (this._started) return;
    this._started = true;
    const sel = await this.selection();
    if (sel) {
      await this.loadSnapshot(sel);
      if (!env.offline) this._observe(sel);
    }
    if (env.offline) return;
    this._installFallbackTriggers();
    // Points created (or matched) after start are picked up by re-running the selection.
    const every = env.config.reselectIntervalMs === undefined ? 300000 : Number(env.config.reselectIntervalMs);
    if (sel && every > 0) {
      const h = env.clock.setInterval(() => {
        this.reselect().catch((e) => env.log.warn('reselect failed', { error: errMessage(e) }));
      }, every);
      this._timers.push({ route: '$reselect', h });
    }
  }

  /** (Re)open the update stream for the current point set. @param {any} sel */
  _observe(sel) {
    const env = this.env;
    if (this._observer) {
      try { this._observer.stop(); } catch { /* ignore */ }
    }
    const uuids = [...this.views.keys()];
    const spec = sel.uuids ? { uuids: sel.uuids } : sel.query !== undefined ? { query: sel.query, layer: sel.layer, uuids } : { layer: sel.layer, uuids };
    this._observer = env.nf.points.observe(spec, (u) => {
      this.onUpdate(u).catch((e) => env.log.warn('point update failed', { error: errMessage(e) }));
    });
  }

  /**
   * Re-run the selection: add newly matched points (with their latest values), drop points that
   * no longer match, recompute names/groups, and tell behaviors (scheduler groups; new points
   * reach their next publish, where birth_certificates rebirths the device).
   * @returns {Promise<{added: string[], removed: string[], changed: string[]}>}
   */
  async reselect() {
    const env = this.env;
    const sel = await this.selection();
    if (!sel) return { added: [], removed: [], changed: [] };
    let pts = sel.uuids && !sel.query ? await env.nf.points.query({ uuids: sel.uuids }, { layer: sel.layer }) : await env.nf.points.query(sel.query, { layer: sel.layer });
    pts = Array.isArray(pts) ? pts : [];
    const now = new Set(pts.map((p) => p.uuid));
    const added = pts.filter((p) => p.uuid && !this.views.has(p.uuid));
    const removed = [...this.views.keys()].filter((u) => !now.has(u));
    // Points already exported whose NF metadata changed (renamed, re-tagged, moved to other
    // equipment): take the new metadata, keep the live value, and recompute names and groups.
    const changed = [];
    for (const p of pts) {
      const v = p.uuid && this.views.get(p.uuid);
      if (!v) continue;
      const fresh = normalizeView(p);
      if (fresh._meta === v._meta) continue;
      for (const k of ['value', 'ts', 'quality', 'status']) fresh[k] = v[k];
      this.views.set(p.uuid, fresh);
      changed.push(p.uuid);
    }
    if (!added.length && !removed.length && !changed.length) return { added: [], removed: [], changed: [] };
    let latest = {};
    if (added.length) {
      try { latest = (await env.nf.points.latest(added.map((p) => p.uuid))) || {}; } catch { latest = {}; }
    }
    for (const u of removed) this.views.delete(u);
    for (const p of added) {
      const v = normalizeView(p);
      if (latest[p.uuid]) mergeLatest(v, latest[p.uuid]);
      this.views.set(v.uuid, v);
    }
    await this.recompute();
    await this.refreshGroupKeys();
    if (!env.offline) this._observe(sel);
    for (const b of env.behaviorInstances || []) {
      if (typeof b.instance.refreshGroups === 'function') {
        try { await b.instance.refreshGroups(); } catch (e) { env.log.warn('refreshGroups failed', { behavior: b.name, error: errMessage(e) }); }
      }
    }
    for (const p of added) {
      const v = this.views.get(p.uuid);
      if (v) await this.onUpdate({ uuid: v.uuid, value: v.value, ts: v.ts, quality: v.quality, status: v.status });
    }
    env.bus.emit('points:selection', { added: added.map((p) => p.uuid), removed, changed });
    env.log.info('selection changed', { added: added.length, removed: removed.length, changed: changed.length });
    return { added: added.map((p) => p.uuid), removed, changed };
  }

  /** @param {any} sel */
  async loadSnapshot(sel) {
    const env = this.env;
    let pts = [];
    if (sel.uuids && !sel.query) {
      pts = await env.nf.points.query({ uuids: sel.uuids }, { layer: sel.layer });
    } else {
      pts = await env.nf.points.query(sel.query, { layer: sel.layer });
    }
    pts = Array.isArray(pts) ? pts : [];
    const uuids = pts.map((p) => p.uuid).filter(Boolean);
    let latest = {};
    if (uuids.length) {
      try {
        latest = (await env.nf.points.latest(uuids)) || {};
      } catch (e) {
        env.log.warn('latest values unavailable', { error: errMessage(e) });
      }
    }
    this.views.clear();
    for (const p of pts) {
      const v = normalizeView(p);
      const l = latest[p.uuid];
      if (l) mergeLatest(v, l);
      this.views.set(v.uuid, v);
    }
    await this.recompute();
  }

  /** Replace the point set directly (fixtures, preview with synthetic points). @param {any[]} points */
  async setPoints(points) {
    this.views.clear();
    for (const p of points) {
      const v = normalizeView(p);
      this.views.set(v.uuid, v);
    }
    await this.recompute({ keepGiven: true });
  }

  /**
   * Recompute device / asset / map / externalName for every view, then detect collisions.
   * @param {{keepGiven?: boolean}} [opts] keepGiven: keep device/externalName already on the view
   */
  async recompute(opts = {}) {
    const env = this.env;
    const exp = env.compiled.export || {};
    const base = await env.baseContext();
    const mapping = env.config.mapping || {};
    const pinned = env.config.pinned || {};
    const pinner = exp.pin ? (env.behaviorInstances || []).find((b) => b.instance && typeof b.instance.pinName === 'function') : null;
    this.issues = [];
    for (const v of this.views.values()) {
      const ctx = Object.assign({}, base, { p: v });
      // a point withheld after a name/device error gets another chance (collisions are redone below)
      if (v.withheld && v.withheldReason !== 'collision') v.withheld = false;
      try {
        if (!(opts.keepGiven && v.device !== undefined) && exp.device) {
          const d = await exp.device.evaluate(ctx);
          v.device = d === undefined || d === null || d === '' ? undefined : String(d);
        }
        const { asset, map } = joinPoint(mapping, v);
        v.asset = asset || (opts.keepGiven && isPlainObject(v.asset) ? v.asset : {});
        v.map = map || (opts.keepGiven && isPlainObject(v.map) ? v.map : {});
        if (asset && asset.device) v.device = String(asset.device);
        if (map) {
          // a units override may be written as a symbol or another vocabulary (°C, degC, ppm,
          // degrees_celsius); templates expect NF's enum, so normalize what we recognize
          if (map.units) v.units = units.fromVocab(map.units) || map.units;
          if (map.writable !== undefined && map.writable !== '') v.writable = map.writable === true || map.writable === 'true' || map.writable === 1;
        }
        if (!(opts.keepGiven && v.externalName !== undefined)) {
          // export.name decides; a point template's `name` is only exposed as p.map.name (use e.g.
          // `{{ $coalesce(p.map.name, …) }}`). Without export.name: p.map.name, else the NF name.
          let name = exp.name ? await exp.name.evaluate(ctx) : map && map.name;
          if (name === undefined || name === null || name === '') name = v.name;
          name = String(name);
          if (pinned[v.uuid]) name = String(pinned[v.uuid]);
          else if (pinner) {
            // a name taken from the mapping (point template `name`) is the operator's choice: it
            // replaces a name pinned earlier, while NF renames still leave pins alone
            const mapped = !!(map && map.name !== undefined && map.name !== null && map.name !== '' && String(map.name) === name);
            const pn = await pinner.instance.pinName(v, name, { mapped });
            if (pn) name = String(pn);
          }
          v.externalName = name;
        }
      } catch (e) {
        this.issues.push({ uuid: v.uuid, message: `name/device: ${errMessage(e)}` });
        v.withheld = true;
      }
    }
    this._detectCollisions(exp.collisions || 'withhold');
  }

  /** @param {'withhold'|'suffix'|'error'} mode */
  _detectCollisions(mode) {
    this.byExternal.clear();
    /** @type {Map<string, any[]>} */
    const seen = new Map();
    const sorted = [...this.views.values()].sort((a, b) => String(a.uuid).localeCompare(String(b.uuid)));
    for (const v of sorted) {
      if (v.withheld && v.withheldReason !== 'collision') continue;
      v.withheld = false;
      v.withheldReason = undefined;
      const k = `${v.device ?? ''}|${v.externalName}`;
      if (!seen.has(k)) seen.set(k, []);
      seen.get(k).push(v);
    }
    for (const [k, list] of seen) {
      if (list.length === 1) {
        this.byExternal.set(k, list[0]);
        continue;
      }
      const uuids = list.map((x) => x.uuid);
      if (mode === 'suffix') {
        this.byExternal.set(k, list[0]);
        for (let i = 1; i < list.length; i++) {
          list[i].externalName = `${list[i].externalName}_${i + 1}`;
          this.byExternal.set(`${list[i].device ?? ''}|${list[i].externalName}`, list[i]);
        }
        this.issues.push({ kind: 'collision', key: k, uuids, message: `name collision on ${k}; suffixed` });
      } else if (mode === 'error') {
        for (const v of list) { v.withheld = true; v.withheldReason = 'collision'; }
        this.issues.push({ kind: 'collision', key: k, uuids, severity: 'error', message: `name collision on ${k}; all withheld` });
      } else {
        this.byExternal.set(k, list[0]);
        for (let i = 1; i < list.length; i++) { list[i].withheld = true; list[i].withheldReason = 'collision'; }
        this.issues.push({ kind: 'collision', key: k, uuids, message: `name collision on ${k}; later points withheld` });
      }
    }
  }

  /**
   * The asset row matched to a device (the first view of that device that has one).
   * @param {string} device @returns {any|undefined}
   */
  assetOfDevice(device) {
    if (device === undefined || device === null) return undefined;
    const d = String(device);
    for (const v of this.views.values()) {
      if (v.device === d && isPlainObject(v.asset) && Object.keys(v.asset).length) return v.asset;
    }
    return undefined;
  }

  /**
   * The exported group of one device: its key, asset row and point views, or null when no
   * exported point belongs to that device (inbound `knownDevicesOnly`).
   * @param {string} device @returns {{key: string, device: string, asset: any, points: any[]}|null}
   */
  deviceGroup(device) {
    if (device === undefined || device === null) return null;
    const d = String(device);
    const points = [];
    let asset = {};
    for (const v of this.views.values()) {
      if (v.device !== d) continue;
      points.push(v);
      if (!Object.keys(asset).length && isPlainObject(v.asset) && Object.keys(v.asset).length) asset = v.asset;
    }
    return points.length ? { key: d, device: d, asset, points } : null;
  }

  /**
   * Resolve an inbound write target (external name, or uuid) within a device.
   * @param {string} target @param {string} [device]
   */
  resolve(target, device) {
    if (device !== undefined) {
      const v = this.byExternal.get(`${device}|${target}`);
      if (v) return v;
    }
    const byUuid = this.views.get(target);
    if (byUuid && (device === undefined || byUuid.device === device)) return byUuid;
    if (device === undefined) {
      const matches = [...this.byExternal.entries()].filter(([k]) => k.endsWith(`|${target}`));
      if (matches.length === 1) return matches[0][1];
    }
    return null;
  }

  /** @param {{uuid: string, value?: any, ts?: any, quality?: any, status?: any}} u */
  async onUpdate(u) {
    const v = this.views.get(u.uuid);
    if (!v) return;
    this.counters.updates++;
    mergeLatest(v, u);
    const env = this.env;
    const info = { uuid: v.uuid, view: v, value: v.value, ts: v.ts };
    for (const b of env.behaviorInstances || []) {
      if (b.instance && typeof b.instance.onPointUpdate === 'function') {
        try {
          await b.instance.onPointUpdate(v, info);
        } catch (e) {
          env.log.warn('behavior onPointUpdate failed', { behavior: b.name, error: errMessage(e) });
        }
      }
    }
    env.bus.emit('points:update', info);
    if (!this.ownedTriggers().has('cov') && !env.offline) {
      for (const r of this.routes) {
        if (!r.triggers.includes('cov')) continue;
        const key = this.groupKeyOf(r, v);
        if (key === undefined) continue;
        this._queueCov(r, key);
      }
    }
  }

  /** @param {any} route @param {string} key */
  _queueCov(route, key) {
    const id = `${route.name}\u0000${key}`;
    if (this._covPending.has(id)) return;
    const env = this.env;
    this._covPending.set(id, env.clock.setTimeout(() => {
      this._covPending.delete(id);
      const group = this.groupsFor(route).get(key);
      if (!group) return;
      const last = this.lastPublished.get(route.name) || new Map();
      const changed = group.points.filter((p) => !last.has(p.uuid) || !sameValue(last.get(p.uuid), p.value));
      if (!changed.length) return;
      this.publishRoute(route.name, { group: key, points: changed, trigger: 'cov', partial: true })
        .catch((e) => env.log.warn('cov publish failed', { route: route.name, error: errMessage(e) }));
    }, 0));
  }

  _installFallbackTriggers() {
    const env = this.env;
    const owned = this.ownedTriggers();
    const intervalMs = Number(env.config.intervalMs) || Number(env.params.interval_ms) || (Number(env.params.sample_rate_sec) * 1000) || 60000;
    for (const r of this.routes) {
      for (const trig of r.triggers) {
        if ((trig === 'interval' || trig === 'heartbeat') && !owned.has(trig)) {
          if (this._timers.some((t) => t.route === r.name)) continue;
          const h = env.clock.setInterval(() => {
            if (!env.connected) return;
            this.publishRoute(r.name, { trigger: trig }).catch((e) => env.log.warn('interval publish failed', { route: r.name, error: errMessage(e) }));
          }, intervalMs);
          this._timers.push({ route: r.name, h });
        } else if (trig.startsWith('event:')) {
          const name = trig.slice(6);
          const off = env.bus.on(name, (data) => {
            this.publishRoute(r.name, { trigger: 'event', event: data }).catch((e) => env.log.warn('event publish failed', { route: r.name, error: errMessage(e) }));
          });
          this._timers.push({ route: r.name, off });
        }
      }
    }
  }

  /** Called by the integration when the MQTT session comes up. */
  async onConnect() {
    const owned = this.ownedTriggers();
    for (const r of this.routes) {
      const trig = r.triggers.find((t) => t === 'connect' || (t === 'birth' && !owned.has('birth')));
      if (trig) {
        await this.publishRoute(r.name, { trigger: trig === 'connect' ? 'interval' : 'birth' }).catch((e) => this.env.log.warn('connect publish failed', { route: r.name, error: errMessage(e) }));
        continue;
      }
      // Without a scheduler, routes driven by interval/cov/heartbeat get a full snapshot on
      // every (re)connect (the scheduler does this itself with republishOnConnect).
      const periodic = r.triggers.filter((t) => (t === 'interval' || t === 'cov' || t === 'heartbeat') && !owned.has(t));
      if (periodic.length && periodic.length === r.triggers.filter((t) => t === 'interval' || t === 'cov' || t === 'heartbeat').length) {
        await this.publishRoute(r.name, { trigger: periodic.includes('interval') ? 'interval' : periodic[0] }).catch((e) => this.env.log.warn('connect publish failed', { route: r.name, error: errMessage(e) }));
      }
    }
  }

  /** Called before a graceful stop. */
  async onStopping() {
    const owned = this.ownedTriggers();
    if (owned.has('death')) return;
    for (const r of this.routes) {
      if (r.triggers.includes('death')) await this.publishRoute(r.name, { trigger: 'death' }).catch(() => {});
    }
  }

  async stop() {
    const env = this.env;
    if (this._observer) {
      try { this._observer.stop(); } catch { /* ignore */ }
      this._observer = null;
    }
    for (const t of this._timers) {
      if (t.h) env.clock.clearInterval(t.h);
      if (t.off) t.off();
    }
    this._timers = [];
    for (const h of this._covPending.values()) env.clock.clearTimeout(h);
    this._covPending.clear();
    this._started = false;
  }

  // ------------------------------------------------------------------ grouping

  /** @param {any} route */
  groupMode(route) {
    const exp = this.env.compiled.export || {};
    return { mode: route.group || exp.group || 'device', expr: route.groupExpr || (route.group ? null : exp.groupExpr) };
  }

  /**
   * Group key of a view for a route (undefined = not exportable in this grouping).
   * Synchronous for the static modes; expression groups use the cached value from groupsFor.
   * @param {any} route @param {any} v
   */
  groupKeyOf(route, v) {
    const { mode, expr } = this.groupMode(route);
    if (expr) return v._groupKeys && v._groupKeys[route.name];
    return staticGroupKey(mode, v, this.env.integration.id);
  }

  /**
   * @param {any} route
   * @returns {Map<string, {key: string, device: string|undefined, asset: any, points: any[]}>}
   */
  groupsFor(route) {
    const { mode, expr } = this.groupMode(route);
    /** @type {Map<string, any>} */
    const groups = new Map();
    for (const v of this.views.values()) {
      if (v.withheld) continue;
      const key = expr ? v._groupKeys && v._groupKeys[route.name] : staticGroupKey(mode, v, this.env.integration.id);
      if (key === undefined || key === null || key === '') continue;
      if (!groups.has(key)) {
        groups.set(key, { key: String(key), device: mode === 'device' || mode === 'point' ? v.device : undefined, asset: isPlainObject(v.asset) && Object.keys(v.asset).length ? v.asset : {}, points: [] });
      }
      const g = groups.get(key);
      if (g.device === undefined && mode === 'device') g.device = v.device;
      if (!Object.keys(g.asset).length && v.asset && Object.keys(v.asset).length) g.asset = v.asset;
      g.points.push(v);
    }
    if (mode === 'point') for (const g of groups.values()) g.device = g.points[0] && g.points[0].device;
    return groups;
  }

  /** Evaluate expression group keys (async) for every view. */
  async refreshGroupKeys() {
    const base = await this.env.baseContext();
    for (const r of this.routes) {
      const { expr } = this.groupMode(r);
      if (!expr) continue;
      for (const v of this.views.values()) {
        v._groupKeys ||= {};
        const k = await expr.evaluate(Object.assign({}, base, { p: v }));
        v._groupKeys[r.name] = k === undefined || k === null ? undefined : String(k);
      }
    }
  }

  // ------------------------------------------------------------------ render & publish

  /**
   * Render and publish a route (behavior api.publish).
   * @param {string} routeName
   * @param {{group?: string|any, points?: any[], event?: any, trigger?: string, partial?: boolean}} [opts]
   * @returns {Promise<any[]>} messages
   */
  async publishRoute(routeName, opts = {}) {
    if (routeName === 'writes' && this.env.compiled.writes && !this.routes.some((r) => r.name === 'writes')) return this.publishWrites(opts);
    const route = this.route(routeName);
    const groups = await this._groupsForPublish(route, opts);
    const out = [];
    for (const g of groups) {
      let msgs;
      try {
        msgs = await this.render(route, { group: g, points: opts.points || g.points, trigger: opts.trigger || 'interval', event: opts.event, partial: opts.partial });
      } catch (e) {
        // a group that cannot render (e.g. a topic level with "/"): shown in the Status tab and its
        // message log, not only in the engine log; the caller (scheduler) still sees the error
        const stat = (this.routeStats[route.name] ||= { published: 0, errors: 0, lastError: null, lastAt: null });
        this.counters.errors++;
        stat.errors++;
        stat.lastError = `${g.device ?? g.key ?? ''}: ${errMessage(e)}`;
        this.env.recordOut({ topic: '', route: route.name, status: 'error', detail: { group: g.key, error: errMessage(e) } });
        throw e;
      }
      for (const m of msgs) {
        if (await this._send(route, m)) out.push(m);
      }
    }
    return out;
  }

  /** @param {any} route @param {any} opts */
  async _groupsForPublish(route, opts) {
    const { expr } = this.groupMode(route);
    if (expr) await this.refreshGroupKeys();
    const all = this.groupsFor(route);
    if (opts.group === undefined || opts.group === null) {
      if (all.size) return [...all.values()];
      // A route with no points (e.g. a node-level birth) still renders once.
      return opts.points ? [{ key: '', device: undefined, asset: {}, points: opts.points }] : (this.views.size ? [] : [{ key: this.env.integration.id, device: undefined, asset: {}, points: [] }]);
    }
    if (isPlainObject(opts.group)) {
      const g = opts.group;
      const known = g.key !== undefined ? all.get(String(g.key)) : undefined;
      return [Object.assign({ key: g.key ?? g.device ?? '', device: g.device, asset: {}, points: known ? known.points : [] }, known || {}, g, { points: g.points || (known ? known.points : opts.points || []) })];
    }
    const g = all.get(String(opts.group));
    if (g) return [g];
    return [{ key: String(opts.group), device: String(opts.group), asset: {}, points: opts.points || [] }];
  }

  /**
   * Render a route for one group into messages, without publishing.
   * @param {any} route
   * @param {{group: any, points?: any[], trigger?: string, event?: any, partial?: boolean, now?: number}} input
   * @param {{dryRun?: boolean}} [opts]
   */
  async render(route, input, opts = {}) {
    const env = this.env;
    const last = this.lastPublished.get(route.name) || new Map();
    const trigger = input.trigger || 'interval';
    const points = (input.points || (input.group && input.group.points) || []).map((p) => {
      const c = Object.assign({}, p);
      delete c._groupKeys;
      delete c.withheld;
      delete c.withheldReason;
      if (c.changed === undefined) c.changed = !last.has(p.uuid) || !sameValue(last.get(p.uuid), p.value);
      if (c.trigger === undefined) c.trigger = trigger;
      return c;
    });
    const g = input.group || {};
    // the asset row's payload types choose which routes run for it (Electracom mapping)
    if (!assetAllows(g.asset, route.name)) return [];
    const ctx = Object.assign(await env.baseContext(), {
      points,
      group: { key: g.key, device: g.device, asset: g.asset || {} },
      trigger,
      partial: !!input.partial,
      event: input.event,
    });
    if (input.now !== undefined) ctx.now = input.now;
    if (opts.dryRun) ctx.dryRun = true;
    for (const r of await env.callBehaviors('beforeRender', route, ctx)) {
      if (r && r.skip) { this.counters.skipped++; return []; }
      if (r && r.vars) Object.assign(ctx, r.vars);
    }
    if (route.when && !(await route.when.evaluate(ctx))) return [];

    const maxItems = route.paging && route.paging.maxItems ? Number(route.paging.maxItems) : 0;
    const maxBytes = route.paging && route.paging.maxBytes ? Number(route.paging.maxBytes) : 0;
    const pages = [];
    if (maxItems > 0 && points.length > maxItems) for (let i = 0; i < points.length; i += maxItems) pages.push(points.slice(i, i + maxItems));
    else pages.push(points);

    const messages = [];
    const renderPage = async (page) => {
      const pctx = Object.assign({}, ctx, { points: page });
      const m = await this._renderOne(route, pctx);
      if (maxBytes > 0 && m.bytes > maxBytes && page.length > 1) {
        const mid = Math.ceil(page.length / 2);
        await renderPage(page.slice(0, mid));
        await renderPage(page.slice(mid));
        return;
      }
      messages.push(m);
    };
    for (const page of pages) await renderPage(page);
    messages.forEach((m, i) => { m.page = { index: i, count: messages.length }; });
    for (const m of messages) {
      const issues = await this.validate(route, m, ctx);
      m.issues = issues;
      m.valid = !issues.some((i) => (i.severity || 'error') === 'error');
    }
    return messages;
  }

  /** @param {any} route @param {any} ctx */
  async _renderOne(route, ctx) {
    const topic = await renderTopic(this.env.deps, route.topic, ctx);
    const payload = route.payload ? await route.payload.evaluate(ctx) : null;
    const properties = route.properties ? await route.properties.evaluate(ctx) : undefined;
    const buffer = route.codec.codec.encode(payload === undefined ? null : payload, { topic });
    const profileDefaults = this.env.publishDefaults || {};
    return {
      route: route.name,
      topic,
      payload,
      buffer,
      bytes: buffer.length,
      qos: route.qos !== undefined ? route.qos : profileDefaults.qos,
      retain: route.retain !== undefined ? route.retain : profileDefaults.retain,
      properties: properties && Object.keys(properties).length ? properties : undefined,
      group: ctx.group && ctx.group.key,
      device: ctx.group && ctx.group.device,
      uuids: (ctx.points || []).map((p) => p.uuid),
      pointValues: (ctx.points || []).map((p) => [p.uuid, p.value]),
    };
  }

  /** @param {any} route @param {any} m @param {any} ctx */
  async validate(route, m, ctx) {
    const env = this.env;
    const rules = (env.compiled.validation || []).filter((r) => !r.routes || r.routes.includes(route.name));
    if (!rules.length) return [];
    try {
      const v = env.validatorFor(rules);
      const issues = await v.check(m.payload, { route: route.name, topic: m.topic, bytes: m.bytes, device: m.device, group: ctx.group, integration: env.integration, state: this.validationState, vars: ctx }) || [];
      // Issues with severity "warning" are reported but do not make the message invalid.
      return issues;
    } catch (e) {
      return [{ rule: 'engine', path: '$', message: `validation failed to run: ${errMessage(e)}` }];
    }
  }

  /**
   * Publish one rendered message, honoring integration.validate.
   * @param {any} route @param {any} m
   * @returns {Promise<boolean>}
   */
  async _send(route, m) {
    const env = this.env;
    const stat = (this.routeStats[route.name] ||= { published: 0, errors: 0, lastError: null, lastAt: null });
    const mode = env.config.validate || 'warn';
    if (!m.valid && mode !== 'off') {
      this.counters.invalid++;
      env.log.warn('payload failed validation', { route: route.name, topic: m.topic, issues: m.issues });
      if (mode === 'drop') {
        this.counters.dropped++;
        env.recordOut({ topic: m.topic, route: route.name, status: 'dropped', detail: { issues: m.issues } });
        return false;
      }
    }
    try {
      await env.publish(m.topic, m.buffer, { qos: m.qos, retain: m.retain, properties: m.properties }, { route: route.name, payload: m.payload });
    } catch (e) {
      this.counters.errors++;
      stat.errors++;
      stat.lastError = errMessage(e);
      env.recordOut({ topic: m.topic, route: route.name, status: 'error', detail: { error: errMessage(e), bytes: m.bytes } });
      if (await env.captureFailed({ topic: m.topic, payload: m.buffer, qos: m.qos, retain: m.retain, properties: m.properties, route: route.name, codec: route.codec.name })) {
        this.counters.captured = (this.counters.captured || 0) + 1;
        return false;
      }
      throw e;
    }
    this.counters.published++;
    this.counters.bytes += m.bytes;
    stat.published++;
    stat.lastAt = env.clock.now();
    const last = this.lastPublished.get(route.name) || new Map();
    for (const [u, val] of m.pointValues) last.set(u, val);
    this.lastPublished.set(route.name, last);
    env.recordOut({ topic: m.topic, route: route.name, status: 'ok', detail: { bytes: m.bytes, points: m.uuids.length } });
    await env.callBehaviors('afterPublish', route, { topic: m.topic, payload: m.payload, qos: m.qos, retain: m.retain, group: m.group, uuids: m.uuids });
    return true;
  }

  /**
   * Render and publish the host `writes` route (OutboundWrite, format §6.3) for one group of
   * NF writes: `api.publish('writes', {group, writes, trigger: 'write'})`.
   * @param {{group?: any, writes?: any[], trigger?: string}} opts
   */
  async publishWrites(opts = {}) {
    const env = this.env;
    const spec = env.compiled.writes;
    if (!spec.topic) throw codedError('E_ROUTE', 'host writes have no topic (document writes need the document behavior)');
    const g = isPlainObject(opts.group) ? opts.group : { key: opts.group === undefined ? '' : String(opts.group) };
    const ctx = Object.assign(await env.baseContext(), {
      writes: opts.writes || [],
      group: { key: g.key ?? '', device: g.device ?? g.key, asset: g.asset || {} },
      points: g.points || (opts.writes || []).map((w) => w.point),
      trigger: opts.trigger || 'write',
    });
    const topic = await env.renderTopic(spec.topic, ctx);
    const payload = spec.payload ? await spec.payload.evaluate(ctx) : null;
    const buffer = spec.codec.codec.encode(payload === undefined ? null : payload, { topic });
    const qos = spec.qos !== undefined ? spec.qos : (env.publishDefaults || {}).qos;
    const retain = spec.retain === true;
    try {
      await env.publish(topic, buffer, { qos, retain }, { route: 'writes', payload });
    } catch (e) {
      env.recordOut({ topic, route: 'writes', status: 'error', detail: { error: errMessage(e), bytes: buffer.length } });
      throw e;
    }
    env.recordOut({ topic, route: 'writes', status: 'ok', detail: { bytes: buffer.length, writes: ctx.writes.length } });
    const m = { route: 'writes', topic, payload, qos, retain, bytes: buffer.length };
    await env.callBehaviors('afterPublish', { name: 'writes' }, m);
    return [m];
  }

  /**
   * Record point values as published for a route (or every route), e.g. after a birth message,
   * so `p.changed` / the COV fallback don't resend them; forwards to the scheduler too.
   * @param {string|null|undefined} routeName @param {Array<{uuid: string, value?: any}>} points
   */
  markPublished(routeName, points) {
    const names = routeName ? [routeName] : this.routes.map((r) => r.name);
    for (const n of names) {
      const last = this.lastPublished.get(n) || new Map();
      for (const p of points || []) if (p && p.uuid) last.set(p.uuid, p.value);
      this.lastPublished.set(n, last);
    }
    for (const b of this.env.behaviorInstances || []) {
      if (b.instance && typeof b.instance.markPublished === 'function' && b.name === 'scheduler') {
        try { b.instance.markPublished(routeName, points); } catch (e) { this.env.log.warn('markPublished failed', { error: errMessage(e) }); }
      }
    }
  }

  /** Views exposed to behaviors (copies without internal fields). */
  pointList() {
    return [...this.views.values()].filter((v) => !v.withheld).map(publicView);
  }

  status() {
    return {
      points: this.views.size,
      withheld: [...this.views.values()].filter((v) => v.withheld).length,
      counters: Object.assign({}, this.counters),
      routes: JSON.parse(JSON.stringify(this.routeStats)),
      issues: this.issues.slice(0, 100),
    };
  }
}

/** @param {string} mode @param {any} v @param {string} integrationId */
function staticGroupKey(mode, v, integrationId) {
  switch (mode) {
    case 'integration': return integrationId;
    case 'point': return v.uuid;
    case 'site': {
      const s = (v.asset && v.asset.site) || (v.attrs && (v.attrs.siteRef || v.attrs['model.siteRef'] || v.attrs.site));
      return s === undefined ? undefined : String(s);
    }
    case 'device':
    default:
      return v.device === undefined ? undefined : String(v.device);
  }
}

/**
 * Fill PointView defaults (format §7.2).
 * @param {any} p
 */
function normalizeView(p) {
  const v = Object.assign({}, p);
  v.attrs = isPlainObject(p.attrs) ? Object.assign({}, p.attrs) : {};
  if (v.class === undefined && v.attrs.class !== undefined) v.class = v.attrs.class;
  if (v.markers === undefined) v.markers = [];
  if (v.units === undefined) v.units = null;
  if (v.value === undefined) v.value = null;
  if (v.ts !== undefined) v.ts = toMs(v.ts) ?? v.ts;
  if (v.quality === undefined) v.quality = 1;
  if (!isPlainObject(v.status)) v.status = { stale: false, fault: false, error: null };
  if (v.writable === undefined) v.writable = false;
  if (!isPlainObject(v.asset)) v.asset = {};
  if (!isPlainObject(v.map)) v.map = {};
  // NF metadata as loaded, before the mapping overrides units/writable (reselect compares it).
  // Not enumerable, so it never reaches templates or payloads.
  Object.defineProperty(v, '_meta', { value: metaKey(v), enumerable: false, writable: true });
  return v;
}

/** The NF metadata of a view that names, groups and maps it (not its value). @param {any} v */
function metaKey(v) {
  return stableStringify([v.name, v.layer, v.attrs, v.units, v.writable, v.class, v.markers, v.hplDriver ?? null, v.parentName ?? null]);
}

/** @param {any} v @param {any} l */
function mergeLatest(v, l) {
  if ('value' in l) v.value = l.value === undefined ? null : l.value;
  if (l.ts !== undefined) v.ts = toMs(l.ts) ?? l.ts;
  if (l.quality !== undefined) v.quality = l.quality;
  if (l.status !== undefined) v.status = l.status;
}

/** @param {any} v */
function publicView(v) {
  const c = Object.assign({}, v);
  delete c._groupKeys;
  delete c.withheld;
  delete c.withheldReason;
  return c;
}

/** @param {any} deps @param {any} compiled @param {any} ctx */
async function renderTopic(deps, compiled, ctx) {
  let topic;
  try {
    const t = deps.topic;
    if (t && typeof t.renderTopic === 'function') topic = await t.renderTopic(compiled, ctx);
    else topic = await compiled.evaluate(ctx);
  } catch (e) {
    if (/** @type {any} */ (e).code === 'E_DEPENDENCY') topic = await compiled.evaluate(ctx);
    else throw e;
  }
  topic = topic === undefined || topic === null ? '' : String(topic);
  if (!topic) throw codedError('E_TOPIC', 'rendered topic is empty');
  if (/[+#]/.test(topic)) throw codedError('E_TOPIC', `rendered topic contains a wildcard: ${topic}`);
  return topic;
}

module.exports = { Exporter, normalizeView, staticGroupKey, renderTopic, publicView };
