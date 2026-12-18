'use strict';
/**
 * scheduler — owns the interval / cov / heartbeat triggers of outbound routes
 * (docs/behaviors.md#scheduler).
 *
 * Per route and per group:
 *  - full_every   publish the whole group on a fixed interval (trigger `interval`)
 *  - cov          publish points whose value (or quality) changed by more than
 *                 the deadband since they were last published by this route
 *                 (absolute `deadband`, relative `deadband_percent`; per point
 *                 `p.map.deadband` / `p.map.cov_increment` override)
 *  - min_interval rate limit: COV publishes for a group are coalesced and sent
 *                 no more often than this
 *  - max_interval guaranteed republish (trigger `heartbeat`): no point goes
 *                 longer than this without being published (DMCE ≤ 60 s rule)
 *
 * Grouping and paging are the engine's: groups come from `api.groups(route)`
 * (or `setGroups()`), and `api.publish(route, {group, points, trigger,
 * partial})` renders and pages. Rates can be changed at runtime with the
 * `config.rates` event (UDMI sample_rate_sec / sample_limit_sec, Electracom).
 * Pure logic on the injected clock.
 */

const { parseDuration } = require('../nf/values');

const KEYS = {
  full_every: ['full_every', 'fullEvery', 'interval'],
  min_interval: ['min_interval', 'minInterval', 'rate_limit'],
  max_interval: ['max_interval', 'maxInterval', 'heartbeat'],
  deadband: ['deadband', 'cov_increment'],
  deadband_percent: ['deadband_percent', 'deadbandPercent'],
  cov: ['cov'],
  partial: ['partial', 'cov_partial'],
  heartbeat_payload: ['heartbeat_payload', 'heartbeatPayload'],
  cov_delay: ['cov_delay', 'covDelay'],
};

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    defaults: { $ref: '#/$defs/rates' },
    routes: { type: 'object', additionalProperties: { $ref: '#/$defs/rates' } },
    pauseOffline: { type: 'boolean', default: true },
    republishOnConnect: { type: 'boolean', default: true },
    minPeriod: { $ref: '#/$defs/duration', description: 'Floor for full_every and max_interval, including rates set at runtime (config.rates from a broker config). Default 1s.' },
  },
  $defs: {
    duration: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] },
    rates: {
      type: 'object',
      properties: {
        full_every: { $ref: '#/$defs/duration' },
        min_interval: { $ref: '#/$defs/duration' },
        max_interval: { $ref: '#/$defs/duration' },
        deadband: { anyOf: [{ type: 'number' }, { type: 'string' }] },
        deadband_percent: { anyOf: [{ type: 'number' }, { type: 'string' }] },
        cov: { type: 'boolean' },
        partial: { type: 'boolean' },
        heartbeat_payload: { enum: ['all', 'due'] },
        cov_delay: { $ref: '#/$defs/duration' },
      },
    },
  },
};

function pick(obj, name) {
  if (!obj) return undefined;
  for (const k of KEYS[name]) if (obj[k] !== undefined) return obj[k];
  return undefined;
}

function routeTriggers(r) {
  const t = r.triggers || r.trigger || [];
  return (Array.isArray(t) ? t : [t]).map(String);
}

function findRoutes(api, options) {
  if (Array.isArray(options.routeList)) return options.routeList;
  if (typeof api.routes === 'function') return api.routes() || [];
  const p = api.protocol || {};
  const role = (api.integration && api.integration.role) || 'edge';
  const cands = [p.outbound, p.roles && p.roles[role] && p.roles[role].outbound,
    p.definition && p.definition.roles && p.definition.roles[role] && p.definition.roles[role].outbound,
    p.source && p.source.roles && p.source.roles[role] && p.source.roles[role].outbound];
  return cands.find(Array.isArray) || [];
}

function create(options = {}, api = {}) {
  const clock = api.clock || require('../clock');
  const log = api.log || { debug() {}, info() {}, warn() {}, error() {} };
  const pauseOffline = options.pauseOffline !== false;
  const republishOnConnect = options.republishOnConnect !== false;

  /** route name -> {route, triggers, base rates} */
  const routes = new Map();
  /** `${route}\0${key}` -> group state */
  const groups = new Map();
  /** route -> group key ('*' = all) -> override rates */
  const overrides = new Map();
  let started = false;
  let online = true;
  /** the first onConnect republishes too: before it, nothing has been published yet */
  let everConnected = false;
  const counters = { interval: 0, cov: 0, heartbeat: 0, suppressed: 0, errors: 0, clamped: 0 };
  const warnedClamp = new Set();

  for (const r of findRoutes(api, options)) {
    const triggers = routeTriggers(r).filter((t) => t === 'interval' || t === 'cov' || t === 'heartbeat');
    if (!triggers.length) continue;
    routes.set(r.name, { route: r, triggers });
  }

  const num = (v, d = 0) => (v === undefined || v === null || v === '' ? d : Number(v));
  const dur = (v) => {
    if (v === undefined) return undefined;
    try { return parseDuration(v); } catch (e) { log.warn('scheduler: bad duration', { value: v }); return undefined; }
  };
  const minPeriodMs = (options.minPeriod !== undefined && options.minPeriod !== null && dur(options.minPeriod)) || 1000;

  /** Effective rates for a route/group (base < defaults < route options < route.schedule < overrides). */
  function rates(routeName, key) {
    const rt = routes.get(routeName);
    const layers = [options.defaults, options.routes && options.routes[routeName], rt && (rt.route.schedule || rt.route.scheduler)];
    const ov = overrides.get(routeName);
    const ovAll = overrides.get('*');
    const out = {};
    for (const name of Object.keys(KEYS)) {
      let v;
      for (const l of layers) { const x = pick(l, name); if (x !== undefined) v = x; }
      for (const o of [ovAll && ovAll.get('*'), ov && ov.get('*'), ovAll && ovAll.get(key), ov && ov.get(key)]) {
        const x = pick(o, name);
        if (x !== undefined) v = x;
      }
      out[name] = v;
    }
    const triggers = rt ? rt.triggers : [];
    let full = dur(out.full_every);
    if (full === undefined && triggers.includes('interval')) full = 60000;
    let maxI = dur(out.max_interval);
    if (maxI === undefined && triggers.includes('heartbeat')) maxI = 60000;
    // A period below the floor (e.g. sample_rate_sec 0.001 in a broker config) would flood the broker.
    const clamp = (v, what) => {
      if (!(v > 0) || v >= minPeriodMs) return v;
      const k = `${routeName}\u0000${key}\u0000${what}`;
      if (!warnedClamp.has(k)) {
        warnedClamp.add(k);
        counters.clamped++;
        log.warn('scheduler: period below minPeriod; using minPeriod', { route: routeName, group: key, [what]: v, minPeriod: minPeriodMs });
      }
      return minPeriodMs;
    };
    full = clamp(full, 'full_every');
    maxI = clamp(maxI, 'max_interval');
    return {
      fullEvery: triggers.includes('interval') && full ? full : null,
      minInterval: dur(out.min_interval) || 0,
      maxInterval: triggers.includes('heartbeat') && maxI ? maxI : null,
      cov: triggers.includes('cov') && out.cov !== false,
      deadband: num(out.deadband),
      deadbandPercent: num(out.deadband_percent),
      partial: out.partial !== false,
      heartbeatPayload: out.heartbeat_payload === 'due' ? 'due' : 'all',
      covDelay: dur(out.cov_delay) || 0,
    };
  }

  // ------------------------------------------------------------ groups
  function gid(route, key) { return `${route}\u0000${key}`; }

  function getGroupsFromApi(routeName) {
    let g = null;
    const rt = routes.get(routeName);
    if (typeof api.groups === 'function') g = api.groups(routeName);
    else if (api.exporter && typeof api.exporter.groupsFor === 'function' && rt) g = api.exporter.groupsFor(rt.route);
    if (!g) return null;
    return g instanceof Map ? [...g.values()] : g;
  }

  /**
   * Replace a route's group membership (all routes when routeName omitted).
   * @param {Array<{key: string, device?: string, asset?: object, points: object[]}>} list
   * @param {string} [routeName]
   */
  function setGroups(list, routeName) {
    const names = routeName ? [routeName] : [...routes.keys()];
    for (const rn of names) {
      if (!routes.has(rn)) continue;
      const seen = new Set();
      for (const g of list || []) {
        const key = String(g.key);
        seen.add(key);
        const id = gid(rn, key);
        let st = groups.get(id);
        if (!st) {
          st = { route: rn, key, group: g, points: new Map(), last: new Map(), pending: new Set(), lastPublishAt: null, covTimer: null, intervalTimer: null, intervalMs: null, hbTimer: null, chain: Promise.resolve(), published: 0 };
          groups.set(id, st);
        }
        st.group = g;
        st.points = new Map((g.points || []).map((p) => [p.uuid, p]));
        // new members count as changed
        for (const u of st.points.keys()) if (!st.last.has(u)) st.pending.add(u);
        for (const u of [...st.last.keys()]) if (!st.points.has(u)) st.last.delete(u);
        if (started) arm(st);
      }
      for (const [id, st] of [...groups]) {
        if (st.route === rn && !seen.has(st.key)) { disarm(st); groups.delete(id); }
      }
    }
  }

  function refreshGroups() {
    for (const rn of routes.keys()) {
      const list = getGroupsFromApi(rn);
      if (list) setGroups(list, rn);
    }
  }

  function groupsOfPoint(uuid) {
    const out = [];
    for (const st of groups.values()) if (st.points.has(uuid)) out.push(st);
    return out;
  }

  // ------------------------------------------------------------ timers
  function arm(st) {
    const r = rates(st.route, st.key);
    if (r.fullEvery) {
      if (st.intervalMs !== r.fullEvery) {
        if (st.intervalTimer) clock.clearInterval(st.intervalTimer);
        st.intervalMs = r.fullEvery;
        st.intervalTimer = clock.setInterval(() => publishGroup(st, 'interval'), r.fullEvery);
      }
    } else if (st.intervalTimer) {
      clock.clearInterval(st.intervalTimer);
      st.intervalTimer = null;
      st.intervalMs = null;
    }
    armHeartbeat(st, r);
  }

  function armHeartbeat(st, r = rates(st.route, st.key)) {
    if (st.hbTimer) { clock.clearTimeout(st.hbTimer); st.hbTimer = null; }
    if (!r.maxInterval || !st.points.size) return;
    const now = clock.now();
    let oldest = Infinity;
    for (const u of st.points.keys()) {
      const l = st.last.get(u);
      const at = l ? l.at : (st.armedAt ?? now);
      if (at < oldest) oldest = at;
    }
    if (st.armedAt === undefined) st.armedAt = now;
    const due = Math.max(0, oldest + r.maxInterval - now);
    st.hbTimer = clock.setTimeout(() => { st.hbTimer = null; heartbeat(st); }, due);
  }

  function disarm(st) {
    if (st.intervalTimer) clock.clearInterval(st.intervalTimer);
    if (st.covTimer) clock.clearTimeout(st.covTimer);
    if (st.hbTimer) clock.clearTimeout(st.hbTimer);
    st.intervalTimer = st.covTimer = st.hbTimer = null;
    st.intervalMs = null;
  }

  // ------------------------------------------------------------ change detection
  function isChange(st, p, r) {
    const l = st.last.get(p.uuid);
    if (!l) return true;
    if ((l.quality ?? 1) !== (p.quality ?? 1)) return true;
    const a = l.value; const b = p.value;
    if (typeof a === 'number' && typeof b === 'number') {
      const map = p.map || {};
      const db = map.deadband !== undefined && map.deadband !== '' ? Number(map.deadband)
        : map.cov_increment !== undefined && map.cov_increment !== '' ? Number(map.cov_increment) : r.deadband;
      const diff = Math.abs(b - a);
      if (db > 0 && diff < db) return false;
      if (r.deadbandPercent > 0 && diff < (Math.abs(a) * r.deadbandPercent) / 100) return false;
      return diff > 0;
    }
    return !(a === b || (a !== null && b !== null && typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b)));
  }

  // ------------------------------------------------------------ publishing
  function enqueue(st, fn) {
    st.chain = st.chain.then(fn, fn).catch((e) => {
      counters.errors++;
      log.warn('scheduler publish failed', { route: st.route, group: st.key, error: e && e.message });
    });
    return st.chain;
  }

  function doPublish(st, pointList, trigger, partial, perPoint) {
    if (!online && pauseOffline) { counters.suppressed++; return Promise.resolve(false); }
    if (!pointList.length) return Promise.resolve(false);
    const now = clock.now();
    const views = pointList.map((p) => {
      const l = st.last.get(p.uuid);
      const changed = !l || l.value !== p.value || (l.quality ?? 1) !== (p.quality ?? 1);
      return Object.assign({}, p, { changed, trigger: (perPoint && perPoint.get(p.uuid)) || trigger });
    });
    const g = st.group || {};
    return Promise.resolve(api.publish(st.route, { group: { key: st.key, device: g.device, asset: g.asset || {}, points: views }, points: views, trigger, partial }))
      .then(() => {
        for (const p of views) st.last.set(p.uuid, { value: p.value, quality: p.quality, at: now });
        for (const p of views) st.pending.delete(p.uuid);
        st.lastPublishAt = now;
        st.published++;
        counters[trigger] = (counters[trigger] || 0) + 1;
        armHeartbeat(st);
        return true;
      });
  }

  function publishGroup(st, trigger) {
    return enqueue(st, () => doPublish(st, [...st.points.values()], trigger, false));
  }

  function heartbeat(st) {
    const r = rates(st.route, st.key);
    if (!r.maxInterval) return;
    if (!online && pauseOffline) return; // re-armed by onConnect
    const now = clock.now();
    const slack = Math.min(1000, r.maxInterval * 0.05);
    const due = [...st.points.values()].filter((p) => { const l = st.last.get(p.uuid); return !l || now - l.at >= r.maxInterval - slack; });
    if (!due.length) { armHeartbeat(st, r); return; }
    const all = r.heartbeatPayload === 'all';
    const list = all ? [...st.points.values()] : due;
    const perPoint = new Map(list.map((p) => [p.uuid, 'heartbeat']));
    enqueue(st, () => doPublish(st, list, 'heartbeat', !all && list.length < st.points.size, perPoint)
      .then((ok) => { if (!ok && online) armHeartbeat(st, r); }));
  }

  function scheduleCov(st) {
    const r = rates(st.route, st.key);
    if (!r.cov || st.covTimer) return;
    const now = clock.now();
    const earliest = st.lastPublishAt === null ? now : st.lastPublishAt + r.minInterval;
    const wait = Math.max(r.covDelay, earliest - now, 0);
    st.covTimer = clock.setTimeout(() => { st.covTimer = null; flushCov(st); }, wait);
  }

  function flushCov(st) {
    const r = rates(st.route, st.key);
    const now = clock.now();
    if (st.lastPublishAt !== null && now - st.lastPublishAt < r.minInterval) { scheduleCov(st); return; }
    const changed = [...st.pending].map((u) => st.points.get(u)).filter((p) => p && isChange(st, p, r));
    st.pending.clear();
    if (!changed.length) return;
    const list = r.partial ? changed : [...st.points.values()];
    const perPoint = new Map(changed.map((p) => [p.uuid, 'cov']));
    enqueue(st, () => doPublish(st, list, 'cov', r.partial && list.length < st.points.size, perPoint));
  }

  /** Engine hook (exporter calls it on every value update). */
  function onPointUpdate(view) {
    if (!view || !view.uuid) return;
    let sts = groupsOfPoint(view.uuid);
    if (!sts.length && (typeof api.groups === 'function' || api.exporter)) { refreshGroups(); sts = groupsOfPoint(view.uuid); }
    for (const st of sts) {
      st.points.set(view.uuid, Object.assign(st.points.get(view.uuid) || {}, view));
      const r = rates(st.route, st.key);
      if (!r.cov) continue;
      if (!isChange(st, st.points.get(view.uuid), r)) continue;
      st.pending.add(view.uuid);
      scheduleCov(st);
    }
  }

  /** Runtime rate change. data: {route?, device?|group?, sample_rate_sec?, sample_limit_sec?, full_every?, min_interval?, max_interval?, deadband?} */
  function setRates(data = {}) {
    const rn = data.route || '*';
    const key = data.group !== undefined ? String(data.group) : data.device !== undefined ? String(data.device) : '*';
    const o = {};
    if (data.sample_rate_sec !== undefined && data.sample_rate_sec !== null) {
      const ms = Number(data.sample_rate_sec) * 1000;
      if (ms > 0) { o.max_interval = ms / 1000; o.full_every = ms / 1000; }
    }
    if (data.sample_limit_sec !== undefined && data.sample_limit_sec !== null) o.min_interval = Number(data.sample_limit_sec);
    for (const k of ['full_every', 'min_interval', 'max_interval', 'deadband', 'deadband_percent', 'cov', 'partial']) {
      if (data[k] !== undefined) o[k] = data[k];
    }
    if (!overrides.has(rn)) overrides.set(rn, new Map());
    const m = overrides.get(rn);
    if (data.reset) m.delete(key); else m.set(key, Object.assign(m.get(key) || {}, o));
    for (const st of groups.values()) {
      if ((rn === '*' || st.route === rn) && (key === '*' || st.key === key)) arm(st);
    }
  }

  let off = null;
  const instance = {
    triggers: ['interval', 'cov', 'heartbeat'],
    setGroups,
    refreshGroups,
    onPointUpdate,
    setRates,
    rates,
    /**
     * Record that these point values were just sent by something else (e.g. a DBIRTH), so the
     * next COV for `routeName` (every managed route when omitted) does not repeat them.
     * @param {string|null|undefined} routeName
     * @param {Array<{uuid: string, value?: any, quality?: any}>} points
     */
    markPublished(routeName, points) {
      const now = clock.now();
      for (const st of groups.values()) {
        if (routeName && st.route !== routeName) continue;
        for (const p of points || []) {
          if (!p || !st.points.has(p.uuid)) continue;
          st.last.set(p.uuid, { value: p.value, quality: p.quality, at: now });
          st.pending.delete(p.uuid);
        }
      }
    },
    /** Force a full publish of a route (or all managed routes). */
    trigger(routeName, trigger = 'interval') {
      const out = [];
      for (const st of groups.values()) if (!routeName || st.route === routeName) out.push(publishGroup(st, trigger));
      return Promise.all(out);
    },
    /** Await all in-flight publishes (tests). */
    idle() { return Promise.all([...groups.values()].map((s) => s.chain)); },
    async start() {
      if (started) return;
      started = true;
      if (typeof api.on === 'function') off = api.on('config.rates', (d) => setRates(d || {}));
      refreshGroups();
      for (const st of groups.values()) arm(st);
    },
    async stop() {
      started = false;
      for (const st of groups.values()) disarm(st);
      if (typeof off === 'function') off();
    },
    async onConnect() {
      const wasOffline = !online || !everConnected;
      everConnected = true;
      online = true;
      if (!wasOffline || !started) return;
      for (const st of groups.values()) {
        if (republishOnConnect) publishGroup(st, routes.get(st.route).triggers.includes('interval') ? 'interval' : 'heartbeat');
        else armHeartbeat(st);
      }
    },
    async onDisconnect() { online = false; },
    status() {
      const out = { online, counters: { ...counters }, routes: {} };
      for (const [rn] of routes) {
        out.routes[rn] = { groups: [], rates: rates(rn, '*') };
      }
      for (const st of groups.values()) {
        out.routes[st.route].groups.push({ key: st.key, points: st.points.size, pending: st.pending.size, published: st.published, lastPublishAt: st.lastPublishAt, rates: rates(st.route, st.key) });
      }
      return out;
    },
  };
  return instance;
}

module.exports = { name: 'scheduler', roles: ['edge', 'host'], optionsSchema, create };
