'use strict';
/**
 * document — full-document topics (docs/behaviors.md#document).
 *
 * A document is a JSON object kept per key (usually per device) that is always
 * published whole, never as a patch. Two modes, chosen per document:
 *
 *  - route mode (`route: state`): the document is rendered by an outbound
 *    route of the role, once per group key. UDMI device side: `state` is a full
 *    document, published at most once per `minInterval` (≥ 1 s), coalesced,
 *    republished on connect and whenever a listed event fires
 *    (`config.applied`, `writeback.state`, …). The route sees the stored
 *    document (if any) as `document` and the reason as `event.reason`.
 *  - topic mode (`topic: "…"`): the behavior stores the document itself and
 *    publishes it with `api.publishRaw`. UDMI backend: `config` is the full
 *    desired state per device. `document.patch` events (emitted by
 *    `outbound_writes` when `roles.host.writes.document` is set) are merged
 *    into the stored document (`$delete` removes a key) and the whole
 *    document is republished, retained.
 *
 * Events consumed: `document.patch` {document, key, device, patch, writes},
 * `document.set` {document, key, doc, topic?}, `document.publish`
 * {document?, key?}, plus each document's `on` events.
 * Store: `document` → {<name>: {<key>: {doc, topic, updatedAt, publishedAt}}}
 * (topic mode, and route mode documents that were set or patched).
 */

const { parseDuration } = require('../nf/values');

const DELETE = Symbol.for('nf-mqtt-bridge.template.delete');

const durationSchema = { anyOf: [{ type: 'string' }, { type: 'number', minimum: 0 }, { type: 'null' }] };

const documentSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    route: { type: 'string', description: 'Route mode: outbound route that renders this document (one message per group key).' },
    topic: { type: 'string', description: 'Topic mode: publish topic template. Bound: key, device, document, doc, point, writes, params, integration, now.' },
    codec: { type: 'string', description: 'Topic mode: codec key (default: the definition\'s only codec).' },
    validate: { anyOf: [{ type: 'string' }, { type: 'boolean' }, { type: 'array', items: { type: 'string' } }], description: 'Topic mode: run the definition\'s validation rules on each published document. A name selects rules whose `routes` list it (plus rules without `routes`); true = every rule; a list of names = rules listing any of them. Honors the integration `validate: warn|drop|off`.' },
    qos: { enum: [0, 1, 2], default: 1 },
    retain: { type: 'boolean', default: true },
    base: { description: 'Topic mode: template merged under the stored document at publish time.' },
    stamp: { description: 'Topic mode: template merged over the stored document at publish time (e.g. version, timestamp).' },
    initial: { type: 'object', description: 'Topic mode: starting content of a new document.' },
    minInterval: { ...durationSchema, description: 'Minimum time between two publishes of one key (default 1s).' },
    debounce: { ...durationSchema, description: 'Coalescing window after a trigger (default 0).' },
    interval: { ...durationSchema, description: 'Periodic republish of every key (default off). May be "{{ params.x }}".' },
    onConnect: { type: 'boolean', default: true, description: 'Republish every key after each (re)connect.' },
    onStart: { type: 'boolean', default: false, description: 'Publish every key when the integration starts (if connected).' },
    onChange: { type: 'boolean', default: false, description: 'Route mode: on point updates, re-render the key and publish when the payload changed.' },
    changeWindow: { ...durationSchema, description: 'onChange: point updates are collected for this long, then each changed key is re-rendered once (default 500ms).' },
    ignore: { type: 'array', items: { type: 'string' }, default: ['timestamp'], description: 'onChange: keys ignored (at any depth) when comparing payloads.' },
    on: {
      description: 'Events that republish. A list of names (key from data.key | data.device | data.group; none = every key), or a map name → key template ("*" = every key, empty = skip).',
      anyOf: [
        { type: 'array', items: { type: 'string' } },
        { type: 'object', additionalProperties: { type: 'string' } },
      ],
    },
    pruneEmpty: { type: 'boolean', default: false, description: 'Remove objects left empty by $delete.' },
    persist: { type: 'boolean', default: true },
  },
};

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    documents: { type: 'object', additionalProperties: documentSchema, description: 'Documents by name.' },
    patchEvent: { type: 'string', default: 'document.patch' },
    storeKey: { type: 'string', default: 'document' },
  },
};

function isPlainObject(o) { return o !== null && typeof o === 'object' && !Array.isArray(o) && !Buffer.isBuffer(o); }

function clone(v) {
  if (v === undefined) return undefined;
  if (Array.isArray(v)) return v.map(clone);
  if (isPlainObject(v)) {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = clone(x);
    return o;
  }
  return v;
}

const isDelete = (v) => v === DELETE || v === '$delete';

/**
 * Apply a patch to a document: objects merge key by key, `$delete` removes a
 * key, everything else (scalars, arrays) replaces. Returns a new object.
 * @param {any} target @param {any} patch @param {{pruneEmpty?: boolean}} [o]
 */
function applyPatch(target, patch, o = {}) {
  if (isDelete(patch)) return undefined;
  if (!isPlainObject(patch)) return clone(patch);
  const out = isPlainObject(target) ? clone(target) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isDelete(v)) { delete out[k]; continue; }
    if (isPlainObject(v)) {
      const merged = applyPatch(out[k], v, o);
      if (o.pruneEmpty && isPlainObject(merged) && !Object.keys(merged).length) delete out[k];
      else out[k] = merged;
    } else out[k] = clone(v);
  }
  return out;
}

/** Deep merge for rendering (base < doc < stamp); no deletes. */
function mergeDeep(a, b) {
  if (b === undefined) return clone(a);
  if (!isPlainObject(a) || !isPlainObject(b)) return clone(b);
  const out = clone(a);
  for (const [k, v] of Object.entries(b)) if (v !== undefined) out[k] = k in out ? mergeDeep(out[k], v) : clone(v);
  return out;
}

function stripKeys(v, keys) {
  if (Array.isArray(v)) return v.map((x) => stripKeys(x, keys));
  if (isPlainObject(v)) {
    const o = {};
    for (const k of Object.keys(v).sort()) if (!keys.has(k)) o[k] = stripKeys(v[k], keys);
    return o;
  }
  return v;
}

function create(options = {}, api = {}) {
  const log = api.log || { debug() {}, info() {}, warn() {}, error() {} };
  const clock = api.clock || require('../clock');
  const store = api.store || null;
  const template = options.template || api.template || require('../template');
  const patchEvent = options.patchEvent || 'document.patch';
  const storeKey = options.storeKey || 'document';
  const defs = isPlainObject(options.documents) ? options.documents : {};

  /** name -> {name, def, mode, compiled templates, timers} */
  const docs = new Map();
  /** name -> Map(key -> {doc, topic, updatedAt, publishedAt}) */
  const data = new Map();
  /** `${name}\0${key}` -> {lastAt, timer, pending: Set<reason>, chain, lastHash} */
  const slots = new Map();
  const counters = { published: 0, coalesced: 0, patches: 0, errors: 0, skipped: 0 };
  const offs = [];
  /** onChange: document name -> Map(uuid -> view) updated since the last check */
  const changed = new Map();
  let changeTimer = null;
  let changeMs = 500;
  let started = false;
  let connected = false;
  let stopped = false;

  for (const [name, def] of Object.entries(defs)) {
    if (!isPlainObject(def)) continue;
    const mode = def.route ? 'route' : def.topic ? 'topic' : null;
    if (!mode) throw Object.assign(new Error(`document ${name}: set either route or topic`), { code: 'E_BEHAVIOR' });
    const d = { name, def, mode, intervalTimer: null };
    const p = `behaviors.document.documents.${name}`;
    if (mode === 'topic') {
      d.topicC = template.compileValue(def.topic, { path: `${p}.topic` });
      d.baseC = def.base !== undefined ? template.compileTemplate(def.base, { path: `${p}.base` }) : null;
      d.stampC = def.stamp !== undefined ? template.compileTemplate(def.stamp, { path: `${p}.stamp` }) : null;
    }
    d.onMap = null;
    if (isPlainObject(def.on)) {
      d.onMap = {};
      for (const [ev, k] of Object.entries(def.on)) d.onMap[ev] = template.compileValue(k, { path: `${p}.on.${ev}` });
    }
    d.ignore = new Set(Array.isArray(def.ignore) ? def.ignore : ['timestamp']);
    docs.set(name, d);
    data.set(name, new Map());
  }

  function baseCtx(extra) {
    return Object.assign({ params: api.params || {}, integration: api.integration || {}, now: clock.now(), session: api.session || {} }, extra || {});
  }

  async function durationOf(v, dflt) {
    if (v === undefined || v === null || v === '') return dflt;
    let x = v;
    if (typeof v === 'string' && v.includes('{{')) x = await template.compileValue(v, { path: 'behaviors.document' }).evaluate(baseCtx());
    if (x === undefined || x === null || x === '') return dflt;
    if (typeof x === 'number' && typeof v === 'string') return x; // expression results are ms (params durations are ms)
    try { return parseDuration(x); } catch (e) { log.warn('document: bad duration', { value: v }); return dflt; }
  }

  function slot(name, key) {
    const id = `${name}\u0000${key}`;
    let s = slots.get(id);
    if (!s) { s = { name, key, lastAt: null, timer: null, pending: new Set(), chain: Promise.resolve(), lastHash: null }; slots.set(id, s); }
    return s;
  }

  async function persist() {
    if (!store) return;
    const out = {};
    for (const [name, m] of data) {
      const d = docs.get(name);
      if (d && d.def.persist === false) continue;
      if (!m.size) continue;
      out[name] = {};
      for (const [k, rec] of m) out[name][k] = rec;
    }
    try { await store.set(storeKey, out); } catch (e) { log.warn('document: persist failed', { error: e.message }); }
  }

  /** Keys of a document: stored keys, plus the route's current groups in route mode. */
  function keysOf(d) {
    const keys = new Set(data.get(d.name).keys());
    if (d.mode === 'route' && typeof api.groups === 'function') {
      try {
        for (const g of api.groups(d.def.route) || []) if (g && g.key !== undefined && g.key !== null && g.key !== '') keys.add(String(g.key));
      } catch (e) { log.debug('document: groups unavailable', { error: e.message }); }
    }
    return [...keys];
  }

  function groupOf(d, key) {
    if (typeof api.groups === 'function') {
      try {
        const g = (api.groups(d.def.route) || []).find((x) => String(x.key) === String(key));
        if (g) return g;
      } catch (_) { /* fall through */ }
    }
    return { key, device: key, asset: {} };
  }

  // ------------------------------------------------------------ publishing

  /** Request a publish of (name, key); coalesced and rate limited. */
  async function request(name, key, reason = 'event') {
    const d = docs.get(name);
    if (!d || stopped) return;
    if (key === '*' || key === undefined || key === null) {
      for (const k of keysOf(d)) await request(name, k, reason);
      return;
    }
    const s = slot(name, String(key));
    if (s.timer) { s.pending.add(reason); counters.coalesced++; return; }
    s.pending.add(reason);
    const now = clock.now();
    const minI = d.minMs ?? 1000;
    const deb = d.debMs ?? 0;
    const earliest = s.lastAt === null ? now : s.lastAt + minI;
    const wait = Math.max(deb, earliest - now, 0);
    if (wait <= 0) return flush(s);
    s.timer = clock.setTimeout(() => { s.timer = null; flush(s).catch(() => {}); }, wait);
    return undefined;
  }

  function flush(s) {
    const reasons = [...s.pending];
    s.pending.clear();
    s.lastAt = clock.now(); // reserve the slot now so back-to-back requests respect minInterval
    s.chain = s.chain.then(() => publishNow(s, reasons)).catch((e) => {
      counters.errors++;
      log.warn('document: publish failed', { document: s.name, key: s.key, error: e && e.message });
    });
    return s.chain;
  }

  async function renderTopicDoc(d, key, rec, extra = {}) {
    const ctx = baseCtx(Object.assign({ key, device: rec.device ?? key, document: rec.doc, doc: rec.doc }, extra));
    const base = d.baseC ? await d.baseC.evaluate(ctx) : undefined;
    const stamp = d.stampC ? await d.stampC.evaluate(ctx) : undefined;
    return mergeDeep(mergeDeep(base === undefined ? {} : base, rec.doc || {}), stamp);
  }

  async function publishNow(s, reasons) {
    const d = docs.get(s.name);
    if (!d || stopped) return;
    const rec = data.get(d.name).get(s.key);
    const reason = reasons[reasons.length - 1] || 'event';
    if (d.mode === 'route') {
      const g = groupOf(d, s.key);
      await api.publish(d.def.route, { group: { key: s.key, device: g.device ?? s.key, asset: g.asset || {} }, trigger: 'event', event: { document: d.name, key: s.key, reason, reasons } });
    } else {
      if (!rec || !rec.topic) { counters.skipped++; log.debug('document: nothing to publish', { document: d.name, key: s.key }); return; }
      const payload = await renderTopicDoc(d, s.key, rec);
      await api.publishRaw({ topic: rec.topic, payload, codec: d.def.codec, qos: d.def.qos ?? 1, retain: d.def.retain !== false, route: `document:${d.name}`, validate: d.def.validate });
      rec.publishedAt = clock.now();
    }
    counters.published++;
  }

  // ------------------------------------------------------------ document changes

  async function setDocument(name, key, doc, opts = {}) {
    const d = docs.get(name);
    if (!d) { log.warn('document: unknown document', { document: name }); return null; }
    const m = data.get(name);
    const k = String(key ?? '');
    const prev = m.get(k) || { doc: d.def.initial ? clone(d.def.initial) : {}, topic: null, updatedAt: null, publishedAt: null };
    const rec = Object.assign({}, prev, { doc: clone(doc), updatedAt: clock.now() });
    if (opts.device !== undefined && opts.device !== null) rec.device = String(opts.device);
    if (opts.topic) rec.topic = opts.topic;
    else if (d.mode === 'topic' && !rec.topic) rec.topic = await renderTopic(d, k, rec, opts);
    m.set(k, rec);
    await persist();
    return rec;
  }

  async function renderTopic(d, key, rec, opts = {}) {
    const writes = opts.writes || [];
    const ctx = baseCtx({ key, device: rec.device ?? key, document: rec.doc, doc: rec.doc, writes, point: writes[0] && writes[0].point, w: writes[0] });
    const t = await d.topicC.evaluate(ctx);
    if (t === undefined || t === null || t === '') throw new Error(`document ${d.name}: topic rendered empty for key ${key}`);
    const s = String(t);
    if (/[+#]/.test(s)) throw new Error(`document ${d.name}: topic contains a wildcard: ${s}`);
    return s;
  }

  async function onPatch(ev) {
    if (!ev || !docs.has(ev.document)) return;
    const d = docs.get(ev.document);
    const k = String(ev.key ?? ev.device ?? '');
    const cur = data.get(d.name).get(k);
    const base = cur ? cur.doc : (d.def.initial ? clone(d.def.initial) : {});
    const next = applyPatch(base, ev.patch === undefined ? {} : ev.patch, { pruneEmpty: !!d.def.pruneEmpty }) || {};
    counters.patches++;
    let topic;
    if (d.mode === 'topic' && (!cur || !cur.topic)) topic = await renderTopic(d, k, { doc: next, device: ev.device }, { writes: ev.writes });
    await setDocument(d.name, k, next, { device: ev.device, topic, writes: ev.writes });
    await request(d.name, k, 'patch');
  }

  async function onSet(ev) {
    if (!ev || !docs.has(ev.document)) return;
    const k = String(ev.key ?? ev.device ?? '');
    await setDocument(ev.document, k, ev.doc || {}, { device: ev.device, topic: ev.topic });
    await request(ev.document, k, 'set');
  }

  async function onPublishRequest(ev = {}) {
    const names = ev && ev.document ? [ev.document] : [...docs.keys()];
    for (const n of names) await request(n, ev && ev.key !== undefined ? ev.key : '*', 'request');
  }

  async function onEvent(d, evName, payload) {
    let key;
    if (d.onMap) {
      const c = d.onMap[evName];
      if (!c) return;
      key = await c.evaluate(baseCtx({ event: payload, data: payload }));
      if (key === undefined || key === null || key === '') return;
    } else if (isPlainObject(payload)) {
      key = payload.key ?? payload.device ?? payload.group;
      if (isPlainObject(key)) key = key.key ?? key.device;
    }
    await request(d.name, key === undefined || key === null ? '*' : String(key), evName);
  }

  /**
   * onChange: point updates are collected for `changeWindow` (a BACnet poll updates many points at
   * once); then each changed key is re-rendered once and published when the payload (minus ignored
   * keys) changed. The groups are built once per batch, not once per update.
   */
  function onPointUpdate(info) {
    const v = info && (info.view || info);
    if (!v || !v.uuid || stopped) return;
    let any = false;
    for (const d of docs.values()) {
      if (d.mode !== 'route' || !d.def.onChange || typeof api.render !== 'function') continue;
      if (!changed.has(d.name)) changed.set(d.name, new Map());
      changed.get(d.name).set(v.uuid, v);
      any = true;
    }
    if (any && !changeTimer) changeTimer = clock.setTimeout(() => { changeTimer = null; flushChanges().catch((e) => log.warn('document: change check failed', { error: e.message })); }, changeMs);
  }

  async function flushChanges() {
    const batch = [...changed];
    changed.clear();
    for (const [name, views] of batch) {
      const d = docs.get(name);
      if (!d || stopped) continue;
      /** uuid -> group, key -> group: one pass over the route's groups */
      const byUuid = new Map();
      const byKey = new Map();
      if (typeof api.groups === 'function') {
        try {
          for (const g of api.groups(d.def.route) || []) {
            byKey.set(String(g.key), g);
            for (const p of g.points || []) byUuid.set(p.uuid, g);
          }
        } catch (_) { /* ignore */ }
      }
      const keys = new Set();
      for (const [uuid, v] of views) {
        const g = byUuid.get(uuid);
        const key = g ? g.key : v.device;
        if (key !== undefined && key !== null) keys.add(String(key));
      }
      for (const key of keys) {
        const s = slot(d.name, key);
        try {
          const group = byKey.get(key) || { key, device: key, asset: {} };
          const msgs = await api.render(d.def.route, { group, trigger: 'event', event: { document: d.name, key, reason: 'change' } });
          const h = JSON.stringify((msgs || []).map((m) => stripKeys(m.payload, d.ignore)));
          if (s.lastHash === null) { s.lastHash = h; continue; }
          if (h !== s.lastHash) { s.lastHash = h; await request(d.name, key, 'change'); }
        } catch (e) {
          log.debug('document: change render failed', { document: d.name, error: e.message });
        }
      }
    }
  }

  async function resolveDurations() {
    const windows = [];
    for (const d of docs.values()) {
      d.minMs = await durationOf(d.def.minInterval, 1000);
      d.debMs = await durationOf(d.def.debounce, 0);
      if (d.def.onChange) windows.push(await durationOf(d.def.changeWindow, 500));
    }
    if (windows.length) changeMs = Math.min(...windows);
  }

  async function armIntervals() {
    for (const d of docs.values()) {
      if (d.intervalTimer) { clock.clearInterval(d.intervalTimer); d.intervalTimer = null; }
      const ms = await durationOf(d.def.interval, 0);
      if (ms > 0) d.intervalTimer = clock.setInterval(() => { request(d.name, '*', 'interval').catch(() => {}); }, ms);
    }
  }

  // ------------------------------------------------------------ instance
  return {
    async start() {
      if (started) return;
      started = true;
      stopped = false;
      const saved = store ? (await store.get(storeKey)) || {} : {};
      for (const [name, m] of data) {
        const s = saved[name];
        if (!isPlainObject(s)) continue;
        for (const [k, rec] of Object.entries(s)) if (isPlainObject(rec)) m.set(k, Object.assign({ doc: {}, topic: null }, rec));
      }
      if (typeof api.on === 'function') {
        offs.push(api.on(patchEvent, (ev) => onPatch(ev).catch((e) => log.warn('document: patch failed', { error: e.message }))));
        offs.push(api.on('document.set', (ev) => onSet(ev).catch((e) => log.warn('document: set failed', { error: e.message }))));
        offs.push(api.on('document.publish', (ev) => onPublishRequest(ev).catch(() => {})));
        const evNames = new Set();
        for (const d of docs.values()) {
          const names = d.onMap ? Object.keys(d.onMap) : Array.isArray(d.def.on) ? d.def.on : [];
          for (const n of names) {
            offs.push(api.on(n, (payload) => onEvent(d, n, payload).catch((e) => log.warn('document: event failed', { event: n, error: e.message }))));
            evNames.add(n);
          }
        }
        if ([...docs.values()].some((d) => d.def.onChange)) offs.push(api.on('points:update', (info) => onPointUpdate(info)));
      }
      await resolveDurations();
      await armIntervals();
      const st = api.connection && typeof api.connection.stats === 'function' ? api.connection.stats() : null;
      connected = !!(st && st.state === 'connected');
      if (connected) for (const d of docs.values()) if (d.def.onStart) await request(d.name, '*', 'start');
    },
    async stop() {
      stopped = true;
      started = false;
      for (const off of offs.splice(0)) if (typeof off === 'function') off();
      for (const d of docs.values()) if (d.intervalTimer) { clock.clearInterval(d.intervalTimer); d.intervalTimer = null; }
      for (const s of slots.values()) if (s.timer) { clock.clearTimeout(s.timer); s.timer = null; }
      if (changeTimer) { clock.clearTimeout(changeTimer); changeTimer = null; }
      changed.clear();
      await persist();
    },
    async onConnect() {
      connected = true;
      for (const d of docs.values()) if (d.def.onConnect !== false) await request(d.name, '*', 'connect');
    },
    async onDisconnect() { connected = false; },
    beforeRender(route, ctx = {}) {
      for (const d of docs.values()) {
        if (d.mode !== 'route' || d.def.route !== route.name) continue;
        const key = ctx.group && ctx.group.key;
        const rec = key !== undefined && key !== null ? data.get(d.name).get(String(key)) : undefined;
        return { vars: { document: rec ? clone(rec.doc) : {} } };
      }
      return undefined;
    },
    vars() {
      const out = {};
      for (const [name, m] of data) out[name] = Object.fromEntries([...m].map(([k, r]) => [k, r.doc]));
      return { documents: out };
    },
    functions() {
      return {
        document: (name, key) => {
          const m = data.get(String(name));
          const r = m && m.get(String(key));
          return r ? clone(r.doc) : undefined;
        },
      };
    },
    // programmatic API (tests, admin)
    get: (name, key) => { const r = data.get(name) && data.get(name).get(String(key)); return r ? clone(r.doc) : undefined; },
    record: (name, key) => { const r = data.get(name) && data.get(name).get(String(key)); return r ? clone(r) : undefined; },
    set: (name, key, doc, opts) => setDocument(name, key, doc, opts),
    patch: (name, key, patch, opts = {}) => onPatch(Object.assign({ document: name, key, patch }, opts)),
    request,
    render: async (name, key) => {
      const d = docs.get(name);
      const rec = d && data.get(name).get(String(key));
      return d && rec && d.mode === 'topic' ? renderTopicDoc(d, String(key), rec) : undefined;
    },
    idle: () => Promise.all([...slots.values()].map((s) => s.chain)),
    status() {
      const out = {};
      for (const [name, d] of docs) {
        out[name] = {
          mode: d.mode,
          route: d.def.route,
          keys: [...data.get(name)].map(([k, r]) => ({ key: k, topic: r.topic || undefined, updatedAt: r.updatedAt, publishedAt: r.publishedAt })),
          pending: [...slots.values()].filter((s) => s.name === name && s.timer).map((s) => s.key),
        };
      }
      return { connected, documents: out, counters: { ...counters } };
    },
  };
}

module.exports = { name: 'document', roles: ['host', 'edge'], optionsSchema, create, applyPatch };
