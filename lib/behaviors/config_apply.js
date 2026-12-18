'use strict';
/**
 * config_apply — UDMI-style device configuration (docs/behaviors.md#config_apply).
 *
 * For each message on a config route (edge role):
 *  1. logs `system.config.receive`;
 *  2. parses the payload (text or already-decoded JSON). On a parse error it
 *     logs `system.config.parse` at ERROR, **keeps the last good config** and
 *     drops the message, so no write is applied;
 *  2b. ignores a config whose `timestamp` is older than the last one applied
 *     for the device, or the same config again (same or older timestamp,
 *     identical content: a retained message or a session redelivered after a
 *     reconnect), so writes released since (TTL, local override) are not made
 *     again. A config with the same timestamp but different content is a new
 *     config and applies. `replays: apply` turns all of this off;
 *  3. records the config per device: `timestamp` → `last_config`, the time it
 *     was applied → `accepted`,
 *     `system.min_loglevel`, the point selection (`pointset.points` keys) and
 *     the rates;
 *  4. adopts `sample_rate_sec` / `sample_limit_sec` by emitting
 *     `config.rates` (per device; the gateway's config applies to every
 *     device), and resets a device override when the config drops them;
 *  5. checks `pointset.state_etag` against the etag of the last state this
 *     integration published for the device. On a mismatch the `set_value`s
 *     are stripped from the message (nothing is written, nothing is
 *     relinquished) and the points are reported `invalid`;
 *  6. marks configured points that the device does not have (extraneous) with
 *     an `invalid` status;
 *  7. after the route ran, logs `system.config.apply` and emits
 *     `config.applied` {device, last_config} (the `document` behavior
 *     republishes state on it).
 * Log entries go to the `logRoute` (UDMI `events/system`) as
 * `event.logentries`, filtered by the config's `min_loglevel`.
 *
 * Template functions: $udmiSelected(device, name), $udmiLastConfig(device),
 * $udmiConfigReceived(device) (ms when the last config was applied),
 * $udmiPointStatus(device, name), $udmiExtraneous(device), $udmiConfig(device).
 * Vars: `configs` = {<device>: {last_config, min_loglevel, points, rates}}.
 * Store: `config_apply` → {devices: {<device>: record}}. Records of devices the integration
 * does not export are forgotten after each point selection (`prune`), and at most `maxDevices`
 * are kept, so config seen on a shared or public broker cannot grow the state file.
 */

const { toMs } = require('../nf/values');

const LEVELS = { DEBUG: 100, INFO: 200, NOTICE: 300, WARNING: 400, ERROR: 500, CRITICAL: 600 };

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    routes: { type: 'array', items: { type: 'string' }, description: 'Inbound routes carrying config documents (default: every route whose kind includes config).' },
    device: { type: 'string', default: '{{ t.device }}', description: 'Device id of a config message (template).' },
    gateway: { type: 'string', description: 'Template giving the gateway device id; its config rates apply to every device.' },
    timestamp: { type: 'string', default: '{{ msg.timestamp }}', description: 'Config timestamp (echoed as last_config).' },
    replays: { enum: ['ignore', 'apply'], default: 'ignore', description: 'A config older than the last applied one for the device, or the same config again (same or older timestamp, identical content): ignore it (default), or apply it again.' },
    points: { type: 'string', default: '{{ msg.pointset.points }}', description: 'Configured points map (keys = external point names).' },
    hasPointset: { type: 'string', default: '{{ $exists(msg.pointset) }}', description: 'True when the config carries a point selection.' },
    selection: { type: 'boolean', default: true, description: 'Adopt the configured points as the authoritative point selection.' },
    extraneous: { type: 'boolean', default: true, description: 'Report configured points the device does not have as invalid.' },
    setValueKey: { type: 'string', default: 'set_value', description: 'Field of a point config that carries a write (stripped on etag mismatch).' },
    etag: { type: 'string', default: '{{ msg.pointset.state_etag }}', description: 'state_etag of the config (template).' },
    stateRoute: { type: 'string', default: 'state', description: 'Outbound route whose published payload holds the reference etag.' },
    etagPath: { type: 'string', default: 'pointset.state_etag', description: 'Dotted path of the etag in the state payload.' },
    rates: {
      type: 'object',
      additionalProperties: { type: 'string' },
      default: { sample_rate_sec: '{{ msg.pointset.sample_rate_sec }}', sample_limit_sec: '{{ msg.pointset.sample_limit_sec }}' },
      description: 'config.rates fields extracted from the config (templates).',
    },
    defaults: { type: 'object', additionalProperties: {}, description: 'Rates emitted for every device at start, e.g. {sample_rate_sec: "{{ params.sample_rate_sec }}"}.' },
    rateRoutes: { type: 'array', items: { type: 'string' }, description: 'Routes that receive config.rates (default: every route).' },
    logRoute: { anyOf: [{ type: 'string' }, { type: 'null' }], default: 'system', description: 'Outbound route for logentries (events/system); null disables.' },
    minLogLevel: { type: 'string', default: '{{ msg.system.min_loglevel }}', description: 'Config field giving the minimum published log level.' },
    defaultMinLogLevel: { type: 'integer', default: 300 },
    logEvent: { type: 'string', default: 'config.log', description: 'Bus event emitted with every batch of log entries.' },
    appliedEvent: { type: 'string', default: 'config.applied' },
    prune: { type: 'boolean', default: true, description: 'After each point selection, forget the config state of devices this integration does not export (the gateway is kept). Skipped while the selection has no points.' },
    maxDevices: { type: 'integer', minimum: 1, default: 1000, description: 'Most device records kept. Beyond it, the devices not exported that sent config longest ago are forgotten first; exported devices and the gateway are always kept.' },
  },
};

function isPlainObject(o) { return o !== null && typeof o === 'object' && !Array.isArray(o) && !Buffer.isBuffer(o); }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
/** JSON with sorted keys, to compare two configs by content. */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

function getPath(obj, dotted) {
  let cur = obj;
  for (const k of String(dotted).split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

function create(options = {}, api = {}) {
  const log = api.log || { debug() {}, info() {}, warn() {}, error() {} };
  const clock = api.clock || require('../clock');
  const store = api.store || null;
  const template = options.template || api.template || require('../template');
  const o = Object.assign({
    device: '{{ t.device }}',
    timestamp: '{{ msg.timestamp }}',
    points: '{{ msg.pointset.points }}',
    hasPointset: '{{ $exists(msg.pointset) }}',
    etag: '{{ msg.pointset.state_etag }}',
    minLogLevel: '{{ msg.system.min_loglevel }}',
    setValueKey: 'set_value',
    stateRoute: 'state',
    etagPath: 'pointset.state_etag',
    defaultMinLogLevel: LEVELS.NOTICE,
    logEvent: 'config.log',
    appliedEvent: 'config.applied',
  }, options);
  if (o.logRoute === undefined) o.logRoute = 'system';
  if (o.selection === undefined) o.selection = true;
  if (o.extraneous === undefined) o.extraneous = true;
  if (o.prune === undefined) o.prune = true;
  const maxDevices = Number.isInteger(o.maxDevices) && o.maxDevices > 0 ? o.maxDevices : 1000;
  const rateTpl = isPlainObject(o.rates) ? o.rates : { sample_rate_sec: '{{ msg.pointset.sample_rate_sec }}', sample_limit_sec: '{{ msg.pointset.sample_limit_sec }}' };

  const P = 'behaviors.config_apply';
  const C = {
    device: template.compileValue(o.device, { path: `${P}.device` }),
    gateway: o.gateway ? template.compileValue(o.gateway, { path: `${P}.gateway` }) : null,
    timestamp: template.compileValue(o.timestamp, { path: `${P}.timestamp` }),
    points: template.compileValue(o.points, { path: `${P}.points` }),
    hasPointset: template.compileValue(o.hasPointset, { path: `${P}.hasPointset` }),
    etag: template.compileValue(o.etag, { path: `${P}.etag` }),
    minLogLevel: template.compileValue(o.minLogLevel, { path: `${P}.minLogLevel` }),
    rates: Object.entries(rateTpl).map(([k, v]) => [k, template.compileValue(v, { path: `${P}.rates.${k}` })]),
  };

  /** device -> {config, last_config, received, min_loglevel, points: string[]|null, rates, etag, statuses: {name: {value_state?, status}}} */
  const devices = new Map();
  /** per inbound message bookkeeping between beforeInbound and afterInbound */
  const inflight = new WeakMap();
  const counters = { received: 0, parsed: 0, parseErrors: 0, replays: 0, applied: 0, etagMismatches: 0, extraneous: 0, logs: 0, pruned: 0 };
  const recentLogs = [];

  function isConfigRoute(route) {
    if (!route) return false;
    if (Array.isArray(o.routes)) return o.routes.includes(route.name);
    const kinds = [].concat(route.kind || route.kinds || []);
    return kinds.includes('config');
  }

  function iso(ms) { return new Date(ms).toISOString(); }

  function entry(category, level, message, detail) {
    const e = { message, category, timestamp: iso(clock.now()), level };
    if (detail) e.detail = detail;
    return e;
  }

  /** Device ids exported right now, or null when the exporter cannot say or has no points yet. */
  function exportedDevices() {
    let pts = null;
    try {
      if (api.exporter && typeof api.exporter.points === 'function') pts = api.exporter.points();
    } catch (_) { pts = null; }
    if (!Array.isArray(pts) || !pts.length) return null;
    return new Set(pts.map((p) => p.device).filter((d) => d !== undefined && d !== null && d !== '').map(String));
  }

  async function gatewayId() {
    if (!C.gateway) return null;
    try {
      const g = await C.gateway.evaluate({ params: api.params || {}, integration: api.integration || {} });
      return g === undefined || g === null || g === '' ? null : String(g);
    } catch (_) {
      return null;
    }
  }

  /**
   * Forget devices that are not ours: with `all`, every device not exported (after a selection);
   * always, the oldest non-exported devices beyond `maxDevices`. Returns how many were dropped.
   * @param {boolean} all
   */
  async function prune(all) {
    const keep = exportedDevices();
    const gw = await gatewayId();
    const ours = (d) => d === gw || (keep !== null && keep.has(d));
    let dropped = 0;
    if (all && o.prune && keep) {
      for (const d of [...devices.keys()]) {
        if (ours(d)) continue;
        devices.delete(d);
        dropped++;
      }
    }
    if (devices.size > maxDevices) {
      const old = [...devices].filter(([d]) => !ours(d)).sort((a, b) => (Number(a[1].received) || 0) - (Number(b[1].received) || 0));
      for (const [d] of old) {
        if (devices.size <= maxDevices) break;
        devices.delete(d);
        dropped++;
      }
    }
    if (dropped) {
      counters.pruned += dropped;
      log.info('config_apply: forgot the config state of devices not exported', { dropped, kept: devices.size });
    }
    return dropped;
  }

  async function persist() {
    if (!store) return;
    await prune(false);
    const out = {};
    for (const [d, r] of devices) out[d] = r;
    try { await store.set('config_apply', { devices: out }); } catch (e) { log.warn('config_apply: persist failed', { error: e.message }); }
  }

  function record(device) {
    let r = devices.get(device);
    if (!r) { r = { config: null, last_config: undefined, received: null, min_loglevel: o.defaultMinLogLevel, points: null, rates: {}, etag: undefined, statuses: {} }; devices.set(device, r); }
    return r;
  }

  /** External names currently exported for a device (from the engine's exporter). */
  function devicePointNames(device) {
    let pts = null;
    try {
      if (api.exporter && typeof api.exporter.points === 'function') pts = api.exporter.points();
    } catch (_) { pts = null; }
    if (!Array.isArray(pts)) return null;
    return new Set(pts.filter((p) => String(p.device) === String(device)).map((p) => String(p.externalName ?? p.name)));
  }

  async function publishLogs(device, entries, minLevel) {
    if (!entries.length) return;
    const shown = entries.filter((e) => e.level >= minLevel);
    for (const e of entries) {
      recentLogs.push(Object.assign({ device }, e));
      while (recentLogs.length > 100) recentLogs.shift();
    }
    if (typeof api.emit === 'function') api.emit(o.logEvent, { device, logentries: entries, published: shown });
    if (!shown.length || !o.logRoute || typeof api.publish !== 'function') return;
    counters.logs += shown.length;
    try {
      await api.publish(o.logRoute, { group: { key: device, device }, trigger: 'event', event: { device, logentries: shown } });
    } catch (e) {
      log.warn('config_apply: log publish failed', { device, error: e.message });
    }
  }

  async function emitRates(device, rates, isGateway) {
    if (typeof api.emit !== 'function') return;
    const routes = Array.isArray(o.rateRoutes) && o.rateRoutes.length ? o.rateRoutes : [undefined];
    const has = Object.values(rates).some((v) => v !== undefined && v !== null);
    for (const route of routes) {
      const d = { reset: !has };
      if (route) d.route = route;
      if (!isGateway) { d.device = device; d.group = device; }
      for (const [k, v] of Object.entries(rates)) if (v !== undefined && v !== null) d[k] = Number(v);
      // scheduler-native names too (seconds): full_every = sample_rate_sec, min_interval = sample_limit_sec
      if (d.sample_rate_sec > 0 && d.full_every === undefined) d.full_every = d.sample_rate_sec;
      if (d.sample_limit_sec !== undefined && d.min_interval === undefined) d.min_interval = d.sample_limit_sec;
      if (isGateway && !has) continue; // never reset the global defaults
      api.emit('config.rates', d);
    }
  }

  function levelOf(v, dflt) {
    if (v === undefined || v === null || v === '') return dflt;
    if (typeof v === 'string' && LEVELS[v.toUpperCase()] !== undefined) return LEVELS[v.toUpperCase()];
    const n = Number(v);
    return Number.isFinite(n) ? n : dflt;
  }

  // ------------------------------------------------------------- hooks
  async function beforeInbound(route, ctx) {
    if (!isConfigRoute(route)) return undefined;
    const dry = !!ctx.dryRun;
    const device = String((await C.device.evaluate(ctx)) ?? '');
    const r = record(device);
    const entries = [entry('system.config.receive', LEVELS.DEBUG, 'received config')];
    if (!dry) { counters.received++; r.received = clock.now(); }

    // parse
    let cfg = ctx.msg;
    let parseError = null;
    if (Buffer.isBuffer(cfg)) cfg = cfg.toString('utf8');
    if (typeof cfg === 'string') {
      try { cfg = JSON.parse(cfg); } catch (e) { parseError = e.message; }
    }
    if (!parseError && !isPlainObject(cfg)) parseError = `config is not a JSON object (${cfg === null ? 'null' : Array.isArray(cfg) ? 'array' : typeof cfg})`;
    if (parseError) {
      entries.push(entry('system.config.parse', LEVELS.ERROR, `config parse failed: ${parseError}; retaining previous config`));
      if (!dry) {
        counters.parseErrors++;
        await publishLogs(device, entries, r.min_loglevel);
        await persist();
      }
      return { drop: true };
    }
    entries.push(entry('system.config.parse', LEVELS.DEBUG, 'parsed config'));

    const ectx = Object.assign(Object.create(null), ctx, { msg: cfg });
    const ts = await C.timestamp.evaluate(ectx);
    // A replay (retained config, redelivered session) is not applied again: the writes it carries
    // may have been released since (TTL, local override). A replay is an older config, or the same
    // content again; a config with the same timestamp but other content is new (a publisher that
    // does not advance the timestamp). Configs without a timestamp always apply.
    const tsMs = toMs(ts);
    const lastMs = toMs(r.last_config);
    const older = tsMs !== null && lastMs !== null && tsMs < lastMs;
    const repeated = tsMs !== null && lastMs !== null && tsMs === lastMs && (r.config === null || r.config === undefined || canon(cfg) === canon(r.config));
    if (o.replays !== 'apply' && (older || repeated)) {
      const reason = older
        ? `config ${ts} is not newer than (older than) the last applied config (${r.last_config}); ignored`
        : `config ${ts} is not newer than the last applied config and repeats it; ignored (change its timestamp to apply it again)`;
      entries.push(entry('system.config.apply', LEVELS.NOTICE, reason));
      if (!dry) {
        counters.replays++;
        await publishLogs(device, entries, r.min_loglevel);
      }
      return { drop: true, reason };
    }
    const minLevel = levelOf(await C.minLogLevel.evaluate(ectx), o.defaultMinLogLevel);
    const hasPs = !!(await C.hasPointset.evaluate(ectx));
    const pts = await C.points.evaluate(ectx);
    const names = isPlainObject(pts) ? Object.keys(pts) : [];
    const rates = {};
    for (const [k, c] of C.rates) {
      const v = await c.evaluate(ectx);
      if (v !== undefined && v !== null && v !== '') rates[k] = v;
    }
    const etag = await C.etag.evaluate(ectx);
    const gw = C.gateway ? await C.gateway.evaluate(ectx) : undefined;
    const isGateway = gw !== undefined && gw !== null && gw !== '' && String(gw) === device;

    const statuses = {};
    let msgOut = cfg;
    let fullDocument;
    const now = clock.now();
    // state_etag check
    if (etag !== undefined && etag !== null && etag !== '' && r.etag !== undefined && String(etag) !== String(r.etag)) {
      const reason = `state_etag mismatch (config ${etag}, current ${r.etag})`;
      msgOut = clone(cfg);
      const outPts = isPlainObject(pts) ? clone(pts) : {};
      for (const [n, pc] of Object.entries(outPts)) {
        if (isPlainObject(pc) && pc[o.setValueKey] !== undefined) {
          statuses[n] = { value_state: 'invalid', status: { message: reason, category: 'pointset.point.invalid', timestamp: iso(now), level: LEVELS.ERROR } };
          delete pc[o.setValueKey];
        }
      }
      // write the stripped points back where the template found them (default msg.pointset.points)
      if (isPlainObject(msgOut.pointset) && isPlainObject(msgOut.pointset.points)) msgOut.pointset.points = outPts;
      fullDocument = false;
      entries.push(entry('system.config.apply', LEVELS.WARNING, reason));
      if (!dry) counters.etagMismatches++;
    }
    // extraneous points
    if (o.extraneous && names.length) {
      const have = devicePointNames(device);
      if (have) {
        for (const n of names) {
          if (have.has(n) || statuses[n]) continue;
          statuses[n] = { status: { message: `point ${n} is not present on this device`, category: 'pointset.point.invalid', timestamp: iso(now), level: LEVELS.ERROR } };
          if (!dry) counters.extraneous++;
        }
      }
    }

    if (!dry) {
      counters.parsed++;
      r.config = cfg;
      r.last_config = ts === undefined || ts === null ? r.last_config : String(ts);
      r.accepted = now;
      r.min_loglevel = minLevel;
      r.points = o.selection && hasPs ? names : null;
      r.rates = rates;
      r.statuses = statuses;
      inflight.set(ctx, { device, entries, isGateway });
      await emitRates(device, rates, isGateway);
    }
    const vars = { msg: msgOut, config: cfg };
    if (fullDocument === false) vars.fullDocument = false;
    return { vars };
  }

  async function afterInbound(route, ctx, result = {}) {
    if (!isConfigRoute(route)) return;
    const f = inflight.get(ctx);
    if (!f) return;
    inflight.delete(ctx);
    const r = record(f.device);
    const errs = (result.errors || []).filter((e) => e && e.message);
    if (errs.length) f.entries.push(entry('system.config.apply', LEVELS.WARNING, `applied config with ${errs.length} error(s)`, errs.map((e) => e.message).join('; ')));
    f.entries.push(entry('system.config.apply', LEVELS.NOTICE, 'applied config'));
    counters.applied++;
    await persist();
    await publishLogs(f.device, f.entries, r.min_loglevel);
    if (typeof api.emit === 'function') api.emit(o.appliedEvent, { device: f.device, last_config: r.last_config, gateway: f.isGateway });
  }

  function afterPublish(route, message) {
    if (!route || route.name !== o.stateRoute || !message) return;
    const key = message.group !== undefined && message.group !== null ? String(message.group) : undefined;
    if (key === undefined) return;
    const etag = getPath(message.payload, o.etagPath);
    if (etag !== undefined) record(key).etag = etag;
  }

  // ------------------------------------------------------------- template helpers
  function selected(device, name) {
    if (!o.selection) return true;
    const r = devices.get(String(device));
    if (!r || !Array.isArray(r.points)) return true;
    return r.points.includes(String(name));
  }
  function pointStatus(device, name) {
    const r = devices.get(String(device));
    const s = r && r.statuses && r.statuses[String(name)];
    return s ? clone(s) : undefined;
  }
  function extraneous(device) {
    const r = devices.get(String(device));
    if (!r || !r.statuses) return {};
    const have = devicePointNames(device);
    const out = {};
    for (const [n, s] of Object.entries(r.statuses)) {
      if (have && have.has(n)) continue;
      if (s.status && s.status.message && /not present/.test(s.status.message)) out[n] = { status: clone(s.status) };
    }
    return out;
  }

  return {
    async start() {
      const saved = store ? (await store.get('config_apply')) || {} : {};
      for (const [d, r] of Object.entries((saved && saved.devices) || {})) if (isPlainObject(r)) devices.set(d, Object.assign(record(d), r));
      if (isPlainObject(o.defaults) && typeof api.emit === 'function') {
        const vals = {};
        for (const [k, v] of Object.entries(o.defaults)) {
          const x = typeof v === 'string' && v.includes('{{') ? await template.compileValue(v, { path: `${P}.defaults.${k}` }).evaluate({ params: api.params || {}, integration: api.integration || {} }) : v;
          if (x !== undefined && x !== null && x !== '') vals[k] = x;
        }
        if (Object.keys(vals).length) await emitRates('*', vals, true);
      }
      // re-adopt persisted per-device rates
      for (const [d, r] of devices) if (r.rates && Object.keys(r.rates).length) await emitRates(d, r.rates, false);
    },
    async stop() { await persist(); },
    /** After each point selection (and the first one at start): forget devices not exported. */
    async refreshGroups() {
      if (await prune(true)) await persist();
    },
    beforeInbound,
    afterInbound,
    afterPublish,
    functions() {
      return {
        udmiSelected: selected,
        udmiLastConfig: (device) => { const r = devices.get(String(device)); return r ? r.last_config : undefined; },
        udmiConfigReceived: (device) => { const r = devices.get(String(device)); return r && r.accepted ? r.accepted : undefined; },
        udmiPointStatus: pointStatus,
        udmiExtraneous: extraneous,
        udmiConfig: (device) => { const r = devices.get(String(device)); return r && r.config ? clone(r.config) : undefined; },
      };
    },
    vars() {
      const configs = {};
      for (const [d, r] of devices) configs[d] = { last_config: r.last_config, min_loglevel: r.min_loglevel, points: r.points, rates: r.rates };
      return { configs };
    },
    // programmatic API (tests, admin)
    device: (d) => { const r = devices.get(String(d)); return r ? clone(r) : undefined; },
    selected,
    status() {
      return {
        devices: [...devices].map(([d, r]) => ({ device: d, last_config: r.last_config, received: r.received, points: Array.isArray(r.points) ? r.points.length : null, rates: r.rates, etag: r.etag, invalid: Object.keys(r.statuses || {}) })),
        counters: { ...counters },
        recentLogs: recentLogs.slice(-20),
      };
    },
  };
}

module.exports = { name: 'config_apply', roles: ['edge'], optionsSchema, create, LEVELS };
