'use strict';
/**
 * sequence — Sparkplug B message sequence numbers (docs/behaviors.md#sequence).
 *
 * Edge role: allocates `seq` (0..modulus-1, wrapping) for the outbound routes
 * that carry one. The counter is scoped per edge node, so NBIRTH, DBIRTH,
 * NDATA, DDATA and DDEATH share it. Routes listed in `resetOn` (NBIRTH) restart
 * the counter at 0. The value is exposed to the payload template as `seq`
 * through a lazy `beforeRender` var: it is only allocated when the engine merges
 * the vars, which happens after earlier behaviors (birth_certificates) had the
 * chance to skip the render. List `birth_certificates` before `sequence`.
 * Dry-run renders (preview, Will rendering) peek without allocating.
 *
 * Host role: validates the seq of every seq-bearing inbound message per node
 * (or per device for the NF legacy profile). A forward jump records the
 * missing numbers as pending and emits `sparkplug.seq_gap`; when late messages
 * fill every pending number it emits `sparkplug.seq_ok`. NBIRTH resets the
 * expectation. birth_certificates turns an unfilled gap into a rebirth request
 * after its reorder timeout. Messages are never dropped for a bad seq.
 *
 * The module also exports small helpers shared by the other Sparkplug
 * behaviors (`helpers`).
 */

const { parseDuration } = require('../nf/values');

// ---------------------------------------------------------------- helpers

const DEFAULT_CAPTURES = { group: 'group', type: 'type', node: 'node', device: 'device' };

/**
 * Topic info for a Sparkplug inbound context, or null when the route did not
 * capture a message type and node.
 * @param {any} ctx
 * @param {Record<string,string>} [captures]
 */
function topicInfo(ctx, captures) {
  const c = Object.assign({}, DEFAULT_CAPTURES, captures || {});
  const t = (ctx && ctx.t) || {};
  const type = t[c.type];
  const node = t[c.node];
  if (!type || !node) return null;
  const group = t[c.group] === undefined ? '' : String(t[c.group]);
  const device = t[c.device] === undefined || t[c.device] === null ? '' : String(t[c.device]);
  const nodeKey = `${group}/${node}`;
  return {
    type: String(type).toUpperCase(),
    group,
    node: String(node),
    device,
    nodeKey,
    deviceKey: device ? `${nodeKey}/${device}` : nodeKey,
  };
}

/** @param {any} ctx */
function isSparkplugMsg(ctx) {
  return !!(ctx && ctx.msg && typeof ctx.msg === 'object' && Array.isArray(ctx.msg.metrics));
}

/** @param {any} msg @param {string} name */
function findMetric(msg, name) {
  if (!msg || !Array.isArray(msg.metrics)) return undefined;
  return msg.metrics.find((m) => m && m.name === name);
}

/**
 * Duration option → ms. Like every behavior duration (docs/behaviors.md), a
 * bare number is seconds; strings go through parseDuration ("500ms", "30s",
 * "PT5M"). Templated options yield "<n>ms" strings (see resolveOptions).
 * @param {any} v @param {number} dflt
 */
function toMs(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'number') return Number.isFinite(v) ? v * 1000 : dflt;
  try {
    const ms = parseDuration(v);
    return ms === undefined || ms === null || Number.isNaN(ms) ? dflt : ms;
  } catch (_) {
    return dflt;
  }
}

/** @param {any} v */
function truthy(v) {
  if (typeof v === 'string') return !['', 'false', '0', 'no', 'off'].includes(v.trim().toLowerCase());
  return !!v;
}

/**
 * Resolve option values that contain `{{ }}` against `{params, integration}`
 * so behavior options can follow protocol parameters
 * (e.g. `reorderTimeout: "{{ params.reorder_timeout }}"`). Templates receive
 * duration parameters as ms, so a templated number under one of
 * `durationKeys` becomes the string "<n>ms".
 * @param {any} options @param {any} api @param {string[]} [durationKeys]
 */
async function resolveOptions(options, api, durationKeys = []) {
  const template = (api && api.template) || require('../template');
  const ctx = { params: (api && api.params) || {}, integration: (api && api.integration) || {} };
  const dk = new Set(durationKeys);
  const walk = async (v, key) => {
    if (typeof v === 'string' && v.includes('{{')) {
      const r = await template.compileValue(v).evaluate(ctx);
      return dk.has(key) && typeof r === 'number' ? `${r}ms` : r;
    }
    if (Array.isArray(v)) return Promise.all(v.map((x) => walk(x)));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = await walk(x, k);
      return out;
    }
    return v;
  };
  return walk(options || {});
}

const nullLog = { debug() {}, info() {}, warn() {}, error() {} };

/** @param {any} api */
function logOf(api) {
  return (api && api.log) || nullLog;
}

/** @param {any} api */
function clockOf(api) {
  return (api && api.clock) || require('../clock');
}

/** @param {any} api */
function roleOf(api) {
  return (api && api.integration && api.integration.role) || 'edge';
}

const helpers = { topicInfo, isSparkplugMsg, findMetric, toMs, truthy, resolveOptions, logOf, clockOf, roleOf, DEFAULT_CAPTURES };

// ---------------------------------------------------------------- behavior

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    modulus: { type: 'integer', minimum: 2, default: 256, description: 'seq wraps to 0 after modulus-1 (Sparkplug: 256).' },
    var: { type: 'string', default: 'seq', description: 'Template variable that receives the allocated seq (edge).' },
    routes: { type: 'array', items: { type: 'string' }, description: 'Edge: outbound routes that carry a seq. Default: every route not in `exclude`.' },
    exclude: { type: 'array', items: { type: 'string' }, default: ['ndeath'], description: 'Edge: routes without a seq (NDEATH).' },
    resetOn: { type: 'array', items: { type: 'string' }, default: ['nbirth'], description: 'Edge: routes whose message restarts the counter at 0 (NBIRTH).' },
    scope: { enum: ['node', 'device'], default: 'node', description: 'Host: validation scope. `device` reproduces the NF legacy per-device counters.' },
    captures: { type: 'object', additionalProperties: { type: 'string' }, description: 'Topic capture names: {group, type, node, device}.' },
    types: { type: 'array', items: { type: 'string' }, default: ['NBIRTH', 'NDATA', 'DBIRTH', 'DDATA', 'DDEATH'], description: 'Host: message types that carry a seq.' },
    birthTypes: { type: 'array', items: { type: 'string' }, description: 'Host: types that reset the expectation. Default NBIRTH (plus DBIRTH with scope device).' },
    validate: { type: 'boolean', default: true, description: 'Host: check sequence numbers.' },
    gapEvent: { type: 'string', default: 'sparkplug.seq_gap' },
    okEvent: { type: 'string', default: 'sparkplug.seq_ok' },
    maxPending: { type: 'integer', minimum: 1, default: 64, description: 'Host: most missing numbers tracked per scope.' },
    storeKey: { type: 'string', default: 'sequence', description: 'Host: store key that may seed expectations.' },
  },
};

/**
 * @param {any} options @param {any} api
 */
async function create(options = {}, api = {}) {
  const opts = await resolveOptions(options, api);
  const log = logOf(api);
  const clock = clockOf(api);
  const role = roleOf(api);
  const modulus = Number(opts.modulus) > 1 ? Number(opts.modulus) : 256;
  const varName = opts.var || 'seq';
  const routes = Array.isArray(opts.routes) ? new Set(opts.routes) : null;
  const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude : ['ndeath']);
  const resetOn = new Set(Array.isArray(opts.resetOn) ? opts.resetOn : ['nbirth']);
  const scope = opts.scope === 'device' ? 'device' : 'node';
  const types = new Set((Array.isArray(opts.types) ? opts.types : ['NBIRTH', 'NDATA', 'DBIRTH', 'DDATA', 'DDEATH']).map((s) => String(s).toUpperCase()));
  const birthTypes = new Set((Array.isArray(opts.birthTypes) ? opts.birthTypes : scope === 'device' ? ['NBIRTH', 'DBIRTH'] : ['NBIRTH']).map((s) => String(s).toUpperCase()));
  const validate = opts.validate !== false;
  const gapEvent = opts.gapEvent || 'sparkplug.seq_gap';
  const okEvent = opts.okEvent || 'sparkplug.seq_ok';
  const maxPending = Number(opts.maxPending) > 0 ? Number(opts.maxPending) : 64;
  const emit = (name, data) => { if (typeof api.emit === 'function') api.emit(name, data); };

  // ---- edge state
  let next = 0;
  let allocated = 0;
  let lastSeq = null;

  /** @param {string} name */
  function carries(name) {
    if (routes) return routes.has(name);
    return !exclude.has(name);
  }

  /** @param {boolean} reset */
  function allocate(reset) {
    if (reset) next = 0;
    const v = next;
    next = (next + 1) % modulus;
    allocated++;
    lastSeq = v;
    return v;
  }

  /** @param {boolean} reset */
  function peek(reset) {
    return reset ? 0 : next;
  }

  // ---- host state
  /** @type {Map<string, {expected: number, pending: Map<number, number>, last: number, gaps: number}>} */
  const scopes = new Map();
  const seen = new WeakSet();
  const counters = { messages: 0, gaps: 0, filled: 0, late: 0, missing: 0, resets: 0 };
  const violations = [];

  function violation(v) {
    violations.push(Object.assign({ ts: clock.now() }, v));
    while (violations.length > 50) violations.shift();
  }

  /** @param {any} route @param {any} ctx */
  function check(route, ctx) {
    if (!validate || !isSparkplugMsg(ctx)) return;
    const info = topicInfo(ctx, opts.captures);
    if (!info) return;
    if (info.type === 'NDEATH') {
      // the node session is over; the next NBIRTH starts a new expectation
      for (const k of [...scopes.keys()]) if (k === info.nodeKey || k.startsWith(`${info.nodeKey}/`)) scopes.delete(k);
      return;
    }
    if (!types.has(info.type)) return;
    if (seen.has(ctx.msg)) return; // several routes matched the same message
    seen.add(ctx.msg);
    counters.messages++;
    const raw = ctx.msg.seq;
    if (raw === null || raw === undefined) {
      counters.missing++;
      violation({ kind: 'missing', key: info.nodeKey, type: info.type });
      log.warn('sparkplug: message without seq', { topic: ctx.topic });
      return;
    }
    const seq = Number(raw);
    const key = scope === 'device' && info.device ? info.deviceKey : info.nodeKey;
    const base = { key, group: info.group, node: info.node, device: info.device, type: info.type };
    if (!Number.isInteger(seq) || seq < 0 || seq >= modulus) {
      violation(Object.assign({ kind: 'range', got: raw }, base));
      log.warn('sparkplug: seq out of range', { topic: ctx.topic, seq: raw });
    }
    if (birthTypes.has(info.type)) {
      const had = scopes.get(key);
      scopes.set(key, { expected: (seq + 1) % modulus, pending: new Map(), last: seq, gaps: had ? had.gaps : 0 });
      counters.resets++;
      if (had && had.pending.size) emit(okEvent, Object.assign({ reset: true }, base));
      return;
    }
    const st = scopes.get(key);
    if (!st) {
      // no birth seen in this process: adopt the stream (birth_certificates asks for a rebirth)
      scopes.set(key, { expected: (seq + 1) % modulus, pending: new Map(), last: seq, gaps: 0 });
      return;
    }
    st.last = seq;
    if (seq === st.expected) {
      st.expected = (seq + 1) % modulus;
      return;
    }
    if (st.pending.has(seq)) {
      st.pending.delete(seq);
      counters.filled++;
      if (!st.pending.size) emit(okEvent, Object.assign({ filled: seq }, base));
      return;
    }
    const ahead = (seq - st.expected + modulus) % modulus;
    if (ahead < modulus / 2) {
      const missing = [];
      for (let i = 0; i < ahead; i++) {
        const s = (st.expected + i) % modulus;
        missing.push(s);
        if (st.pending.size < maxPending) st.pending.set(s, clock.now());
      }
      st.expected = (seq + 1) % modulus;
      st.gaps++;
      counters.gaps++;
      violation(Object.assign({ kind: 'gap', expected: missing[0], got: seq, missing }, base));
      log.warn('sparkplug: seq gap', { topic: ctx.topic, expected: missing[0], got: seq });
      emit(gapEvent, Object.assign({ expected: missing[0], got: seq, missing }, base));
      return;
    }
    // behind and not pending: a duplicate (QoS 1 redelivery) or very late message
    counters.late++;
    violation(Object.assign({ kind: 'late', expected: st.expected, got: seq }, base));
  }

  return {
    async start() {
      // Host: the store key `sequence` may seed expectations {"<scope key>": {expected}}
      // (fixtures, diagnostics). Live state is not persisted: after a restart the host
      // re-learns the stream, and birth_certificates asks for a rebirth.
      if (role !== 'host' || !api.store) return;
      const seed = await api.store.get(opts.storeKey || 'sequence');
      if (!seed || typeof seed !== 'object') return;
      for (const [k, v] of Object.entries(seed)) {
        const e = Number(v && typeof v === 'object' ? v.expected : v);
        if (Number.isInteger(e)) scopes.set(k, { expected: e % modulus, pending: new Map(), last: (e - 1 + modulus) % modulus, gaps: 0 });
      }
    },
    beforeRender(route, ctx) {
      if (role !== 'edge' || !route || !carries(route.name)) return undefined;
      const reset = resetOn.has(route.name);
      const dry = !!(ctx && ctx.dryRun);
      let value;
      const vars = {};
      Object.defineProperty(vars, varName, {
        enumerable: true,
        get() {
          if (value === undefined) value = dry ? peek(reset) : allocate(reset);
          return value;
        },
      });
      return { vars };
    },
    beforeInbound(route, ctx) {
      if (role !== 'host') return undefined;
      check(route, ctx);
      return undefined;
    },
    onDisconnect() {
      if (role === 'edge') next = 0;
    },
    /** Edge: the next seq that will be allocated. */
    peek: () => next,
    /** Host: validation state of a node/device scope key. */
    state: (key) => {
      const st = scopes.get(key);
      return st ? { expected: st.expected, pending: [...st.pending.keys()], last: st.last, gaps: st.gaps } : null;
    },
    status() {
      if (role === 'edge') return { role, next, last: lastSeq, allocated, modulus };
      const s = {};
      for (const [k, st] of scopes) s[k] = { expected: st.expected, pending: [...st.pending.keys()], gaps: st.gaps };
      return { role, modulus, scope, counters: Object.assign({}, counters), scopes: s, violations: violations.slice(-20) };
    },
  };
}

module.exports = { name: 'sequence', roles: ['host', 'edge'], optionsSchema, create, helpers };
