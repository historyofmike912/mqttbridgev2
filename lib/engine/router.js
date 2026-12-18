'use strict';
/**
 * Inbound router (host and edge roles), format §6.1/§6.2/§7.3.
 *
 * Pipeline per message: match → decode → beforeInbound → foreach → PointMapping → identity uuid
 * → nf.points.upsert (new/changed metadata) → nf.points.writeData (values) → afterInbound.
 * Kind `death` marks points stale, `write`/`config` collect writes for the writeback path,
 * `event`/`command` emit on the integration bus, `capture` stores per-device values.
 * All matching routes run in definition order unless a route is `final`. Errors are isolated
 * per route.
 */
const { nameUuid, isUuid } = require('./uuid');
const { attrString, hashOf, toMs, isPlainObject, errMessage, codedError } = require('./util');
const { Ring } = require('./ring');
const { assetAllows } = require('../mapping/payload-types');

const DEATH_SCOPE_EXCLUDE = new Set(['type', 'kind', 'msgType', 'messageType', 'ns', 'namespace', 'verb', 'suffix', 'rest']);

class Router {
  /**
   * @param {any} env  the owning Integration (see Integration for the members used)
   */
  constructor(env) {
    this.env = env;
    /** @type {Map<string, string>} uuid → metadata hash */
    this.metaHash = new Map();
    /** @type {Map<string, any>} uuid → last upserted point record */
    this.pointsByUuid = new Map();
    /** @type {Map<string, {value: any, ts: number}>} uuid → last value written to NF (driver /read) */
    this.lastValue = new Map();
    /** @type {Map<string, Record<string,string>>} uuid → topic captures it was last seen under */
    this.entityOf = new Map();
    this.counters = { received: 0, matched: 0, unmatched: 0, decodeErrors: 0, errors: 0, points: 0, values: 0, writes: 0, events: 0, dropped: 0 };
    /** @type {Record<string, {matched: number, errors: number, lastError: string|null, lastAt: number|null}>} */
    this.routeStats = {};
    this.recent = new Ring(env.recentSize || 200);
  }

  /** @param {string} name */
  _stat(name) {
    return (this.routeStats[name] ||= { matched: 0, errors: 0, lastError: null, lastAt: null });
  }

  /**
   * Handle one MQTT message.
   * @param {string} topic
   * @param {Buffer} payload
   * @param {any} [packet]
   * @param {{dryRun?: boolean, route?: string}} [opts]
   * @returns {Promise<{matched: string[], points: any[], writes: any[], events: any[], stale: string[], errors: any[]}>}
   */
  async handle(topic, payload, packet, opts = {}) {
    const env = this.env;
    const dryRun = !!opts.dryRun;
    if (!dryRun) this.counters.received++;
    const summary = { matched: [], points: [], writes: [], events: [], stale: [], errors: [] };
    /** @type {Map<string, any>} */
    const decoded = new Map();
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload === undefined || payload === null ? '' : payload);
    this._bytes = buf.length;
    const props = (packet && packet.properties) || {};

    for (const route of env.compiled.inbound) {
      if (opts.route && route.name !== opts.route) continue;
      if (!route.pattern) continue;
      if (env.config.readOnly && route.kinds.some((k) => k === 'write' || k === 'config' || k === 'command')) continue;
      const t = route.pattern.match(topic);
      if (!t) continue;
      const stat = this._stat(route.name);
      try {
        if (!decoded.has(route.codec.name)) {
          try {
            decoded.set(route.codec.name, { msg: route.codec.codec.decode(buf, { topic }) });
          } catch (e) {
            if (!dryRun) this.counters.decodeErrors++;
            decoded.set(route.codec.name, { error: codedError(/** @type {any} */ (e).code || 'E_DECODE', `decode failed (${route.codec.name}): ${errMessage(/** @type {Error} */ (e))}`) });
          }
        }
        const dec = decoded.get(route.codec.name);
        if (dec.error) throw dec.error;
        const msg = dec.msg;
        const ctx = Object.assign(await env.baseContext(), { t, topic, msg, props, route: { name: route.name, kind: route.kinds } });
        if (dryRun) ctx.dryRun = true;
        if (route.def.fullDocument) ctx.fullDocument = true;

        // knownDevicesOnly: a message for a device this integration does not export is ignored
        // (another site on a shared broker, or a stranger on a public one). A known device's group
        // and points are in ctx, so `when` can compare the topic with the one we publish under.
        if (route.def.knownDevicesOnly && env.exporter && typeof env.exporter.deviceGroup === 'function') {
          const dg = t.device === undefined ? null : env.exporter.deviceGroup(String(t.device));
          if (!dg) {
            const message = `unknown device ${t.device === undefined ? '(none in topic)' : t.device}: not exported by this integration`;
            summary.errors.push({ route: route.name, message, code: 'E_UNKNOWN_DEVICE' });
            if (!dryRun) this.counters.dropped++;
            this._record(topic, route.name, 'ignored', { error: message }, dryRun);
            continue;
          }
          ctx.group = { key: dg.key, device: dg.device, asset: dg.asset };
          ctx.points = dg.points;
        }
        if (route.when && !(await route.when.evaluate(ctx))) continue;
        summary.matched.push(route.name);
        if (!dryRun) { stat.matched++; stat.lastAt = env.clock.now(); }

        // the asset row's payload types choose which routes run for it (Electracom mapping)
        const device = t.device;
        const asset = device !== undefined && env.exporter && typeof env.exporter.assetOfDevice === 'function' ? env.exporter.assetOfDevice(device) : undefined;
        if (asset && !assetAllows(asset, route.name)) {
          const message = `${route.name} is not in the payload types of asset ${device}`;
          summary.errors.push({ route: route.name, message, code: 'E_PAYLOAD_TYPE' });
          if (!dryRun) { this.counters.dropped++; stat.errors++; stat.lastError = message; }
          this._record(topic, route.name, 'refused', { error: message }, dryRun);
          if (route.final) break;
          continue;
        }

        let dropped = false;
        let dropReason;
        for (const r of await env.callBehaviors('beforeInbound', route, ctx)) {
          if (r && r.drop) { dropped = true; dropReason = r.reason; break; }
          if (r && r.vars) Object.assign(ctx, r.vars);
        }
        if (dropped) {
          // a behavior that says why (e.g. config_apply: a replayed config) is reported, so a dry run shows it
          if (dropReason) summary.errors.push({ route: route.name, message: String(dropReason), code: 'E_DROPPED' });
          if (!dryRun) this.counters.dropped++;
          this._record(topic, route.name, 'dropped', dropReason ? { error: String(dropReason) } : null, dryRun);
          if (route.final) break;
          continue;
        }

        if (route.capture) {
          const cap = await route.capture.evaluate(ctx);
          if (isPlainObject(cap)) {
            const key = captureKey(t, topic);
            const all = (env.store.getSync('captured') || {});
            const merged = Object.assign({}, all[key] || {}, stripUndefined(cap));
            ctx.captured = merged;
            if (!dryRun) await env.store.set('captured', Object.assign({}, all, { [key]: merged }));
          }
        } else {
          const all = env.store.getSync('captured');
          if (all) ctx.captured = all[captureKey(t, topic)] || {};
        }

        const result = await this._runRoute(route, ctx, { dryRun });
        summary.points.push(...result.points);
        summary.writes.push(...result.writes);
        summary.events.push(...result.events);
        summary.stale.push(...result.stale);
        summary.errors.push(...result.errors);

        if (!dryRun) {
          await this._apply(route, ctx, result);
          await env.callBehaviors('afterInbound', route, ctx, result);
        }
        this._record(topic, route.name, 'ok', { points: result.points.length, writes: result.writes.length, events: result.events.length, errors: result.errors.length }, dryRun);
        if (result.errors.length && !dryRun) {
          stat.errors += result.errors.length;
          stat.lastError = result.errors[result.errors.length - 1].message;
        }
      } catch (e) {
        const err = /** @type {Error & {code?: string}} */ (e);
        summary.errors.push({ route: route.name, message: errMessage(err), code: err.code });
        if (!dryRun) {
          this.counters.errors++;
          stat.errors++;
          stat.lastError = errMessage(err);
          env.log.warn('inbound route failed', { route: route.name, topic, error: errMessage(err) });
        }
        this._record(topic, route.name, 'error', { error: errMessage(err) }, dryRun);
      }
      if (route.final && summary.matched.includes(route.name)) break;
    }
    if (!summary.matched.length) {
      if (!dryRun) this.counters.unmatched++;
      this._record(topic, null, 'unmatched', null, dryRun);
    } else if (!dryRun) this.counters.matched++;
    return summary;
  }

  /**
   * @param {string} topic @param {string|null} route @param {string} status @param {any} detail @param {boolean} dryRun
   */
  _record(topic, route, status, detail, dryRun) {
    if (dryRun) return;
    this.recent.push({ ts: this.env.clock.now(), dir: 'in', topic, route, status, detail: Object.assign({ bytes: this._bytes }, detail || {}) });
  }

  /**
   * Evaluate one route's body (foreach + mapping) without side effects.
   * @param {any} route @param {any} ctx @param {{dryRun?: boolean}} opts
   */
  async _runRoute(route, ctx, opts) {
    const env = this.env;
    const result = { route: route.name, points: [], writes: [], events: [], stale: [], errors: [], membership: null };
    const kinds = route.kinds;
    const items = await this._items(route, ctx);

    if (kinds.includes('death')) {
      result.stale.push(...this._deathScope(route, ctx));
    }

    for (const itemCtx of items) {
      try {
        if ((kinds.includes('data') || kinds.includes('metadata')) && route.point) {
          const pt = await this._mapPoint(route, itemCtx, kinds);
          if (pt) result.points.push(pt);
        }
        if ((kinds.includes('write') || kinds.includes('config')) && route.write) {
          const w = await this._mapWrite(route, itemCtx);
          if (w && w.error) result.errors.push({ route: route.name, message: w.error, target: w.target });
          else if (w) result.writes.push(w);
        }
        if ((kinds.includes('event') || kinds.includes('command') || kinds.includes('ack') || kinds.includes('config')) && route.event) {
          const name = await route.event.name.evaluate(itemCtx);
          const data = route.event.data ? await route.event.data.evaluate(itemCtx) : { topic: itemCtx.topic, t: itemCtx.t, msg: itemCtx.msg };
          if (name) result.events.push({ name: String(name), data });
        }
      } catch (e) {
        result.errors.push({ route: route.name, message: errMessage(/** @type {Error} */ (e)), code: /** @type {any} */ (e).code });
      }
    }

    // membership: replace — points of this entity not present in a full message get pruned.
    if (route.point && route.point.membership && result.points.length) {
      const mode = await route.point.membership.evaluate(ctx);
      if (mode === 'replace') {
        const scope = `${route.name}|${captureKey(ctx.t, ctx.topic)}`;
        const prev = (env.store.getSync('membership') || {})[scope] || [];
        const now = result.points.map((p) => p.uuid);
        const nowSet = new Set(now);
        result.membership = { scope, uuids: now, pruned: prev.filter((u) => !nowSet.has(u)) };
      }
    }
    return result;
  }

  /**
   * Expand foreach into per-item contexts.
   * @param {any} route @param {any} ctx
   */
  async _items(route, ctx) {
    if (!route.foreach) return [ctx];
    const fe = route.foreach;
    const src = await fe.path.evaluate(ctx);
    if (src === undefined || src === null) return [];
    /** @type {any[]} */
    const out = [];
    const push = async (bind) => {
      const c = Object.assign(Object.create(null), ctx, bind);
      if (fe.where && !(await fe.where.evaluate(c))) return;
      out.push(c);
    };
    if (Array.isArray(src)) {
      for (let i = 0; i < src.length; i++) {
        if (Array.isArray(fe.as)) await push({ [fe.as[0]]: i, [fe.as[1]]: src[i], $index: i });
        else await push({ [fe.as]: src[i], $index: i });
      }
    } else if (isPlainObject(src)) {
      let i = 0;
      for (const [k, v] of Object.entries(src)) {
        if (Array.isArray(fe.as)) await push({ [fe.as[0]]: k, [fe.as[1]]: v, $index: i });
        else await push({ [fe.as]: { key: k, value: v }, $index: i });
        i++;
      }
    } else {
      await push({ [Array.isArray(fe.as) ? fe.as[1] : fe.as]: src, $index: 0 });
    }
    return out;
  }

  /**
   * PointMapping → point record (§6.2). Returns null when no key.
   * @param {any} route @param {any} ctx @param {string[]} kinds
   */
  async _mapPoint(route, ctx, kinds) {
    const env = this.env;
    const pm = route.point;
    const ev = async (c) => (c ? c.evaluate(ctx) : undefined);
    const key = await ev(pm.key);
    if (key === undefined || key === null || key === '') return null;
    const keyStr = typeof key === 'string' ? key : JSON.stringify(key);
    const identity = env.compiled.identity || {};
    const layer = env.defaultLayer;
    let uuid;
    if (identity.uuid) {
      let k = keyStr;
      if (identity.uuid.key) {
        const kk = await identity.uuid.key.evaluate(Object.assign(Object.create(null), ctx, { key: keyStr }));
        if (kk !== undefined && kk !== null) k = String(kk);
      }
      uuid = nameUuid(identity.uuid.namespace, k, identity.uuid.algorithm);
    } else {
      uuid = nameUuid(env.defaultNamespace, `${env.integration.id}/${keyStr}`, 'sha1');
    }
    const name = await ev(pm.name);
    const parent = await ev(pm.parent);
    /** @type {Record<string, string>} */
    const attrs = {};
    if (pm.attrs) {
      const raw = await pm.attrs.evaluate(ctx);
      if (isPlainObject(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (k === '*') {
            if (isPlainObject(v)) for (const [k2, v2] of Object.entries(v)) { const s = attrString(v2); if (s !== undefined) attrs[k2] = s; }
            continue;
          }
          const s = attrString(v);
          if (s !== undefined) attrs[k] = s;
        }
      }
    }
    const units = await ev(pm.units);
    const writable = await ev(pm.writable);
    const en = await ev(pm.enum);
    const value = kinds.includes('data') || pm.hasValue ? await ev(pm.value) : undefined;
    const tsRaw = await ev(pm.timestamp);
    const quality = await ev(pm.quality);
    const historical = await ev(pm.historical);
    const ts = toMs(tsRaw) ?? env.clock.now();
    // Structured components of the app layer (app.json): integration, device, topic, point.
    // Mapping-provided attrs win; `integration` always names the owner (driver write routing).
    if (attrs.device === undefined && parent !== undefined && parent !== null) attrs.device = String(parent);
    if (attrs.point === undefined) attrs.point = keyStr;
    if (env.protocolLayer && attrs.protocolLayer === undefined) attrs.protocolLayer = env.protocolLayer;
    attrs.integration = env.integration.id;
    return {
      key: keyStr,
      uuid,
      layer,
      name: name === undefined || name === null ? keyStr : String(name),
      parent: parent === undefined || parent === null ? undefined : String(parent),
      attrs,
      units: units === undefined || units === null || units === '' ? undefined : units,
      writable: writable === undefined ? undefined : !!writable,
      enum: Array.isArray(en) ? en.map(String) : undefined,
      value: kinds.includes('metadata') && !kinds.includes('data') && !pm.hasValue ? undefined : value,
      ts,
      quality: quality === undefined ? undefined : quality,
      historical: historical === undefined ? undefined : !!historical,
      t: ctx.t,
      topic: ctx.topic,
    };
  }

  /**
   * InboundWrite (§7.3) → write record, resolving the external target to a point.
   * @param {any} route @param {any} ctx
   */
  async _mapWrite(route, ctx) {
    const env = this.env;
    const w = route.write;
    const value = w.value ? await w.value.evaluate(ctx) : undefined;
    const relinquish = w.relinquish ? !!(await w.relinquish.evaluate(ctx)) : false;
    if (value === undefined && !relinquish) return null;
    const target = w.target ? await w.target.evaluate(ctx) : undefined;
    const device = w.device ? await w.device.evaluate(ctx) : undefined;
    const priority = w.priority ? await w.priority.evaluate(ctx) : undefined;
    const lifetime = w.lifetime ? await w.lifetime.evaluate(ctx) : undefined;
    const direct = w.point ? await w.point.evaluate(ctx) : undefined;
    if (direct) {
      const pv = env.exporter && env.exporter.views.get(String(direct));
      if (!pv) return { error: `unknown write point ${direct}`, target: String(direct) };
      return { point: pv, uuid: pv.uuid, target: pv.externalName, device: device === undefined || device === null ? pv.device : String(device), value: relinquish ? null : value, relinquish, priority: priority === undefined ? undefined : Number(priority), lifetime, route: route.name };
    }
    if (target === undefined || target === null || target === '') return { error: 'write has no target', target };
    const point = env.resolveTarget ? await env.resolveTarget(String(target), device === undefined || device === null ? undefined : String(device)) : null;
    if (!point) return { error: `unknown write target ${device !== undefined ? device + '/' : ''}${target}`, target };
    return {
      point,
      uuid: point.uuid,
      target: String(target),
      device: device === undefined || device === null ? point.device : String(device),
      value: relinquish ? null : value,
      relinquish,
      priority: priority === undefined ? undefined : Number(priority),
      lifetime,
      route: route.name,
    };
  }

  /**
   * Points under the entity named by a death message. A behavior may set ctx.deathScope
   * (array of uuids, or an object of captures) in beforeInbound; otherwise the captures of the
   * death topic, minus message-type captures, select the points last seen under them.
   * @param {any} route @param {any} ctx
   */
  _deathScope(route, ctx) {
    if (Array.isArray(ctx.deathScope)) return ctx.deathScope.filter(isUuid);
    const scope = isPlainObject(ctx.deathScope) ? ctx.deathScope : Object.fromEntries(
      Object.entries(ctx.t || {}).filter(([k, v]) => v !== '' && v !== undefined && !DEATH_SCOPE_EXCLUDE.has(k)));
    const keys = Object.keys(scope);
    const out = [];
    for (const [uuid, t] of this.entityOf) {
      if (keys.every((k) => t && t[k] === scope[k])) out.push(uuid);
    }
    return out;
  }

  /**
   * Apply a route result: upsert changed metadata, write values, mark stale, prune, writes, events.
   * @param {any} route @param {any} ctx @param {any} result
   */
  async _apply(route, ctx, result) {
    const env = this.env;
    const nf = env.nf;
    const now = env.clock.now();
    if (result.points.length) {
      const upserts = [];
      const data = [];
      for (const p of result.points) {
        if (p.t) this.entityOf.set(p.uuid, p.t);
        const prevRec = this.pointsByUuid.get(p.uuid);
        const rec = {
          uuid: p.uuid,
          layer: p.layer,
          name: p.name,
          parentName: p.parent ?? prevRec?.parentName,
          // `topic` is recorded the first time only, so per-message-type topics don't churn metadata.
          attrs: Object.assign(p.topic ? { topic: p.topic } : {}, prevRec ? prevRec.attrs : {}, p.attrs),
          units: p.units ?? prevRec?.units,
          enum: p.enum ?? prevRec?.enum,
          writable: p.writable ?? prevRec?.writable,
          hplDriver: p.layer,
        };
        const h = hashOf(rec);
        if (this.metaHash.get(p.uuid) !== h) {
          upserts.push(rec);
          this.metaHash.set(p.uuid, h);
          this.pointsByUuid.set(p.uuid, rec);
        }
        if (p.value !== undefined) this.lastValue.set(p.uuid, { value: p.value, ts: p.ts });
        if (p.value !== undefined || (p.quality !== undefined && p.quality !== 1 && p.quality !== true)) {
          const entry = { uuid: p.uuid, layer: p.layer, values: [], errors: [] };
          const bad = p.quality === 0 || p.quality === false || (typeof p.quality === 'string' && p.quality !== '');
          if (p.value !== undefined) entry.values.push({ ts: p.ts, value: p.value });
          if (bad) entry.errors.push({ ts: p.ts, message: typeof p.quality === 'string' ? p.quality : 'bad quality' });
          data.push(entry);
        }
      }
      if (upserts.length) {
        try {
          await nf.points.upsert(upserts);
          this.counters.points += upserts.length;
        } catch (e) {
          for (const u of upserts) this.metaHash.delete(u.uuid);
          throw e;
        }
        // Persist the point registry so ownership (driver/actions routing) and metadata hashes
        // survive restarts.
        await env.store.set('points', Object.fromEntries(this.pointsByUuid));
      }
      if (data.length) {
        await nf.points.writeData(data);
        this.counters.values += data.length;
        if (typeof env.noteIngested === 'function') env.noteIngested(result.points.filter((p) => p.value !== undefined));
      }
    }
    if (result.membership) {
      const all = env.store.getSync('membership') || {};
      if (result.membership.pruned.length) {
        await nf.points.markStale(result.membership.pruned, now);
        for (const u of result.membership.pruned) this.entityOf.delete(u);
      }
      await env.store.set('membership', Object.assign({}, all, { [result.membership.scope]: result.membership.uuids }));
    }
    if (result.stale.length) await nf.points.markStale(result.stale, now);
    if (result.writes.length) {
      this.counters.writes += result.writes.length;
      const errs = await env.handleInboundWrites(result.writes, ctx);
      if (Array.isArray(errs)) for (const e of errs) result.errors.push(Object.assign({ route: route.name }, e));
    }
    for (const ev of result.events) {
      this.counters.events++;
      env.api.emit(ev.name, ev.data);
    }
  }

  /** Restore the point registry persisted by a previous run. */
  restore() {
    const saved = this.env.store.getSync('points');
    if (!saved || typeof saved !== 'object') return 0;
    for (const [uuid, rec] of Object.entries(saved)) {
      this.pointsByUuid.set(uuid, rec);
      this.metaHash.set(uuid, hashOf(rec));
    }
    return this.pointsByUuid.size;
  }

  status() {
    return { counters: Object.assign({}, this.counters), routes: JSON.parse(JSON.stringify(this.routeStats)), knownPoints: this.pointsByUuid.size };
  }
}

/** @param {Record<string,string>} t @param {string} topic */
function captureKey(t, topic) {
  if (t && (t.device || t.node)) return [t.node, t.device].filter(Boolean).join('/');
  return t && Object.keys(t).length ? Object.keys(t).sort().map((k) => `${k}=${t[k]}`).join('&') : topic;
}

/** @param {Record<string, any>} o */
function stripUndefined(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

module.exports = { Router, captureKey };
