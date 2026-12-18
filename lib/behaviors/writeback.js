'use strict';
/**
 * writeback — applies inbound MQTT writes to NF through the command service,
 * governed by the write policy (format §8, internals "Write policy → command
 * service", docs/behaviors.md#writeback).
 *
 * Responsibilities:
 *  - policy layering: protocol `writePolicy` < behavior options `writePolicy`
 *    < integration `writePolicy` < per point `p.map.writePolicy`;
 *  - command contexts (integration | device | point | message), named by a
 *    template, started once and adopted by name;
 *  - lifetime (none | duration | expression giving ms or an ISO time), kept
 *    alive past the service's 24 h cap, extendOnWrite;
 *  - onConflict / onError / onLocalOverride (yield | hold | reassert), detected from other
 *    NF commands and, with `overrideDetect: [command, value]`, from the point's value moving
 *    away from ours outside NF (overrideAfter, overrideTolerance) /
 *    relinquish (onNull | onAbsent | never) / onDisconnect / dedupe /
 *    kill switch / allow / readOnly / confirm;
 *  - per point value_state machine (updating → applied | invalid | failure |
 *    overridden) with UDMI-style status entries, a per-device etag, and an
 *    audit ring buffer.
 *
 * Engine contract: `onWrites(writes, ctx)` receives the router's write
 * records `{point, uuid, target, device, value, relinquish, priority,
 * lifetime, route}` for one inbound message; `afterInbound(route, ctx,
 * result)` is used for `relinquish: onAbsent` (full-document routes) and to
 * mark unknown targets invalid.
 */

const crypto = require('crypto');
const { parseDuration, toMs, valuesEqual } = require('../nf/values');
const { pendingWriteMessage, describeDeviceError } = require('../nf/describe-error');

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    writePolicy: { type: 'object' },
    fullDocument: { anyOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'string' } }] },
    readOnly: { type: 'boolean' },
    auditSize: { type: 'integer', minimum: 0, default: 200 },
    awaitConfirm: { type: 'boolean', default: false },
    observeOverrides: { type: 'boolean', default: true },
    overridePollMs: { type: 'integer', minimum: 1000, default: 15000 },
    keepaliveMarginMs: { type: 'integer', minimum: 1000 },
    pendingWindowMs: { type: 'integer', minimum: 0, default: 3000 },
    pendingRecheckMs: { type: 'integer', minimum: 1000, default: 15000 },
    writeLayer: { type: 'string' },
  },
};

const { DEFAULT_POLICY, CONTEXT_NAMES, writeLayerFor } = require('./write-policy-defaults');

const STATUS = {
  invalid: { category: 'pointset.point.invalid', level: 500 },
  failure: { category: 'pointset.point.failure', level: 500 },
  overridden: { category: 'pointset.point.overridden', level: 300 },
  updating: { category: 'pointset.point.updating', level: 200 },
  applied: { category: 'pointset.point.applied', level: 200 },
};

const MAX_COMMAND_MS = 24 * 3600 * 1000;
const PENDING_MSG = 'write still pending delivery';

function isPlainObject(o) { return o !== null && typeof o === 'object' && !Array.isArray(o); }

function mergePolicy(...layers) {
  const out = {};
  for (const l of layers) {
    let x = l;
    if (typeof x === 'string') { try { x = JSON.parse(x); } catch (_) { x = null; } }
    if (!isPlainObject(x)) continue;
    for (const [k, v] of Object.entries(x)) if (v !== undefined) out[k] = v;
  }
  return out;
}

function protocolPolicy(api) {
  const p = api.protocol || {};
  return p.writePolicy || (p.definition && p.definition.writePolicy) || (p.source && p.source.writePolicy) || {};
}

function create(options = {}, api = {}) {
  const log = api.log || { debug() {}, info() {}, warn() {}, error() {} };
  const clock = api.clock || require('../clock');
  const nf = api.nf;
  const store = api.store || memoryStore();
  const template = options.template || api.template || require('../template');
  const integration = api.integration || { id: 'integration', role: 'edge' };
  const integrationCfg = api.config || {};
  const readOnly = !!(options.readOnly || integration.readOnly || integrationCfg.readOnly);
  const auditSize = options.auditSize ?? 200;
  const awaitConfirm = !!options.awaitConfirm;
  const writeLayer = options.writeLayer;

  const basePolicy = mergePolicy(DEFAULT_POLICY, protocolPolicy(api), options.writePolicy || options.policy,
    integration.writePolicy || integrationCfg.writePolicy);

  // --------------------------------------------------------------- state
  /** name -> context record */
  const contexts = new Map();
  /** uuid -> held write {uuid, layer, value, priority, context, device, point, p, ts} */
  const held = new Map();
  /** `${device}\0${point}` -> {value_state, status, uuid, value, ts} */
  const states = new Map();
  const etags = new Map();
  const audit = [];
  const chains = new Map();
  const reassertTimers = new Map();
  /** uuid -> timer re-checking a write NF has not delivered yet */
  const pendingTimers = new Map();
  const ourCommandIds = new Set();
  const counters = { writes: 0, relinquished: 0, refused: 0, failed: 0, deduped: 0, overridden: 0, expired: 0 };
  let killed = false;
  /** the policy's `enabled` (often a template such as a kill-switch parameter) evaluated at start */
  let policyDisabled = basePolicy.enabled === false;
  let messageSeq = 0;
  let disconnectTimer = null;
  let actionObserver = null;
  let valueTimer = null;
  const compiled = new Map();
  const offs = [];

  // ------------------------------------------------------------- helpers
  function compile(v) {
    let c = compiled.get(v);
    if (!c) {
      c = template.compileValue(v, { path: 'writePolicy' });
      compiled.set(v, c);
    }
    return c;
  }
  async function evalField(v, ctx) {
    if (typeof v === 'string' && v.includes('{{')) return compile(v).evaluate(ctx);
    return v;
  }

  function policyFor(p) {
    const pp = p && p.map && p.map.writePolicy;
    return pp ? mergePolicy(basePolicy, pp) : basePolicy;
  }

  function relinquishModes(pol) {
    const r = pol.relinquish;
    return new Set(Array.isArray(r) ? r : String(r || '').split(/[,\s|]+/).filter(Boolean));
  }

  function parseConfirm(c) {
    const s = String(c || 'command_reply');
    const [mode, d] = s.split(':');
    let ms = 0;
    if (d) { try { ms = parseDuration(d) || 0; } catch (_) { ms = 0; } }
    if (mode === 'point_error_window') return { mode, ms: ms || 6000 };
    if (mode === 'echo') return { mode, ms: ms || 10000 };
    if (mode === 'none') return { mode, ms: 0 };
    return { mode: 'command_reply', ms: 0 };
  }

  /** lifetime spec -> {kind: 'none'} | {kind: 'duration', ms} | {kind: 'at', at} */
  async function lifetimeOf(raw, ctx) {
    if (raw === undefined || raw === null || raw === 'none' || raw === '' || raw === false) return { kind: 'none' };
    const isExpr = typeof raw === 'string' && raw.includes('{{');
    let v = isExpr ? await evalField(raw, ctx) : raw;
    if (v === undefined || v === null || v === 'none' || v === '') return { kind: 'none' };
    if (typeof v === 'number') return { kind: 'duration', ms: isExpr ? v : v * 1000 };
    if (v instanceof Date) return { kind: 'at', at: v.getTime() };
    const s = String(v).trim();
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
      const at = toMs(s);
      if (at === null) throw new Error(`invalid lifetime time ${s}`);
      return { kind: 'at', at };
    }
    if (isExpr && /^\d+(\.\d+)?$/.test(s)) return { kind: 'duration', ms: Number(s) };
    return { kind: 'duration', ms: parseDuration(s) };
  }

  function baseCtx(ctx) {
    const c = Object.assign({}, ctx || {});
    c.params = c.params || api.params || {};
    c.integration = c.integration || integration;
    c.now = clock.now();
    return c;
  }

  function addAudit(e) {
    if (!auditSize) return;
    audit.push(Object.assign({ ts: clock.now() }, e));
    while (audit.length > auditSize) audit.shift();
  }

  function stateKey(device, point) { return `${device ?? ''}\u0000${point ?? ''}`; }

  function recomputeEtag(device) {
    const entries = [...states.entries()].filter(([k]) => k.startsWith(`${device ?? ''}\u0000`))
      .map(([k, s]) => [k, s.value_state, s.status && s.status.message]).sort();
    const h = crypto.createHash('sha1').update(JSON.stringify(entries)).digest('hex').slice(0, 8);
    etags.set(String(device ?? ''), h);
  }

  function setState(device, point, uuid, valueState, message, extra = {}) {
    const k = stateKey(device, point);
    const prev = states.get(k);
    if (valueState === null) {
      if (!prev) return;
      states.delete(k);
    } else {
      const st = STATUS[valueState];
      if (message !== undefined && message !== null && typeof message !== 'string') {
        message = typeof message.message === 'string' && message.message ? message.message : JSON.stringify(message);
      }
      const status = valueState === 'applied' || valueState === 'updating' ? null
        : { message: message || valueState, category: st.category, level: st.level, timestamp: new Date(clock.now()).toISOString() };
      if (prev && prev.value_state === valueState && (prev.status && prev.status.message) === (status && status.message) && !extra.force) return;
      states.set(k, { value_state: valueState, status, uuid, value: extra.value, ts: clock.now() });
    }
    recomputeEtag(device);
    const out = states.get(k);
    if (typeof api.emit === 'function') {
      try {
        api.emit('writeback.state', { device, point, uuid, value_state: out ? out.value_state : null, status: out ? out.status : null, etag: etags.get(String(device ?? '')) });
      } catch (e) { log.warn('writeback: state listener failed', { error: e.message }); }
    }
  }

  function serialize(key, fn) {
    const prev = chains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    chains.set(key, next.catch(() => {}));
    return next;
  }

  async function persistHeld() {
    const o = {};
    for (const [u, h] of held) o[u] = { uuid: u, layer: h.layer, value: h.value, priority: h.priority, context: h.context, device: h.device, point: h.point, ts: h.ts };
    await store.set('writeback:held', o);
  }
  async function persistContexts() {
    const o = {};
    for (const [n, c] of contexts) o[n] = { id: c.id, target: c.target, cmdExpiresAt: c.cmdExpiresAt, persistent: c.persistent };
    await store.set('writeback:contexts', o);
  }

  // ------------------------------------------------------------ contexts
  function targetFrom(life) {
    if (life.kind === 'none') return null;
    if (life.kind === 'at') return life.at;
    return clock.now() + life.ms;
  }

  function armContext(c) {
    if (c.timer) { clock.clearTimeout(c.timer); c.timer = null; }
    const now = clock.now();
    // message contexts are never kept alive: each message makes a new one
    const needsKeepalive = c.type !== 'message' && (c.target === null || c.target > c.cmdExpiresAt);
    if (needsKeepalive) {
      const remaining = Math.max(0, c.cmdExpiresAt - now);
      const margin = Math.min(options.keepaliveMarginMs || 3600000, remaining / 2);
      c.timer = clock.setTimeout(() => keepalive(c), Math.max(0, remaining - margin));
    } else {
      c.timer = clock.setTimeout(() => contextExpired(c, 'expired'), Math.max(0, c.cmdExpiresAt - now));
    }
  }

  async function keepalive(c) {
    c.timer = null;
    if (contexts.get(c.name) !== c) return;
    const want = c.target === null ? clock.now() + MAX_COMMAND_MS : Math.min(c.target, clock.now() + MAX_COMMAND_MS);
    try {
      const r = await nf.commands.extend(c.id, want);
      c.cmdExpiresAt = (r && r.expiresAt) || want;
      armContext(c);
      await persistContexts();
    } catch (e) {
      log.warn('writeback: keepalive extend failed; context lost', { context: c.name, error: e.message });
      contextExpired(c, 'lost');
    }
  }

  function contextExpired(c, reason) {
    if (c.timer) { clock.clearTimeout(c.timer); c.timer = null; }
    if (contexts.get(c.name) !== c) return;
    contexts.delete(c.name);
    ourCommandIds.delete(c.id);
    for (const [u, h] of [...held]) {
      if (h.context !== c.name) continue;
      held.delete(u);
      counters.expired++;
      setState(h.device, h.point, u, null);
      addAudit({ action: reason === 'expired' ? 'expired' : 'released', device: h.device, point: h.point, uuid: u, value: h.value, commandId: c.id, reason });
    }
    persistHeld().catch(() => {});
    persistContexts().catch(() => {});
  }

  async function ensureContext(name, life, type) {
    const now = clock.now();
    let c = contexts.get(name);
    const target = targetFrom(life);
    if (c && c.cmdExpiresAt > now) {
      return c;
    }
    if (c) contextExpired(c, 'expired');
    const args = { name };
    if (target === null) args.durationMs = null;
    else args.expiresAt = Math.min(target, now + MAX_COMMAND_MS);
    if (target !== null && target <= now) throw Object.assign(new Error('lifetime is already in the past'), { invalid: true });
    const r = await nf.commands.start(args);
    c = { name, id: String(r.id), target, cmdExpiresAt: r.expiresAt || (target === null ? now + MAX_COMMAND_MS : Math.min(target, now + MAX_COMMAND_MS)), persistent: target === null, timer: null, adopted: !!r.adopted, type };
    contexts.set(name, c);
    ourCommandIds.add(c.id);
    if (r.adopted) {
      // an adopted command keeps its old expiry: move it to what we want now
      const want = target === null ? now + MAX_COMMAND_MS : Math.min(target, now + MAX_COMMAND_MS);
      if (Math.abs(want - c.cmdExpiresAt) > 1000) {
        try { const x = await nf.commands.extend(c.id, want); c.cmdExpiresAt = (x && x.expiresAt) || want; } catch (e) { log.warn('writeback: extend of adopted context failed', { context: name, error: e.message }); }
      }
    }
    armContext(c);
    persistContexts().catch(() => {});
    addAudit({ action: r.adopted ? 'context_adopted' : 'context_started', context: name, commandId: c.id, expiresAt: c.cmdExpiresAt });
    return c;
  }

  async function extendContext(c, life, pol) {
    // A context reused from before may carry another lifetime than this write asks for (the
    // setting changed, e.g. relinquish_after 5m -> 0, or the command was adopted): bring it in line,
    // or the write would expire with the old command, or never.
    if (life.kind === 'none') {
      if (c.target === null) return;
      c.target = null;
      c.persistent = true;
      const want = clock.now() + MAX_COMMAND_MS;
      const r = await nf.commands.extend(c.id, want);
      c.cmdExpiresAt = (r && r.expiresAt) || want;
      armContext(c);
      persistContexts().catch(() => {});
      return;
    }
    if (life.kind === 'duration' && !pol.extendOnWrite && c.target !== null) return;
    const target = targetFrom(life);
    c.target = target;
    const want = Math.min(target, clock.now() + MAX_COMMAND_MS);
    if (Math.abs(want - c.cmdExpiresAt) < 1) { armContext(c); return; }
    const r = await nf.commands.extend(c.id, want);
    c.cmdExpiresAt = (r && r.expiresAt) || want;
    armContext(c);
    persistContexts().catch(() => {});
  }

  // -------------------------------------------------------- local override
  function ensureObserver() {
    if (actionObserver || options.observeOverrides === false || !nf || !nf.commands || typeof nf.commands.observe !== 'function') return;
    actionObserver = nf.commands.observe({}, (a) => { onAction(a).catch((e) => log.warn('writeback: action handling failed', { error: e.message })); });
  }

  async function onAction(a) {
    if (a.type === 'END_COMPLETE' && ourCommandIds.has(String(a.commandId))) {
      const c = [...contexts.values()].find((x) => x.id === String(a.commandId));
      if (c) contextExpired(c, a.value === 'expired' ? 'expired' : 'ended');
      return;
    }
    // the command that held a point above ours ended or let go of it: look again
    if (a.type === 'END_COMPLETE' || a.type === 'CLEAR_WRITE' || a.type === 'CLEAR_WRITEBACK_WRITE') {
      for (const h of [...held.values()]) {
        if (h.shadowedBy && h.shadowedBy === String(a.commandId) && (!a.uuid || a.uuid === h.uuid)) await recheckShadow(h);
      }
      if (a.type === 'END_COMPLETE') return;
    }
    if (a.type !== 'WRITE' || !a.uuid) return;
    const h = held.get(a.uuid);
    if (!h) return;
    const ours = ourCommandIds.has(String(a.commandId));
    const st = states.get(stateKey(h.device, h.point));
    if (ours) {
      if (h.shadowedBy) { await recheckShadow(h); return; }
      if (st && st.value_state === 'overridden' && !a.error) {
        setState(h.device, h.point, h.uuid, 'applied', null, { value: h.value });
        addAudit({ action: 'override_ended', device: h.device, point: h.point, uuid: h.uuid, value: h.value });
      }
      return;
    }
    if (a.error) return;
    if (!detectModes(policyFor(h.p)).has('command')) return;
    await handleOverride(h, { source: 'command', value: a.value, commandId: a.commandId, by: `command ${a.commandId}` });
  }

  /**
   * Points of `list` ({uuid, priority}) that another running command holds at a higher priority
   * (a lower number) than ours: our write is in place but not in effect until that command
   * ends. Map uuid -> {commandId, name, priority, value}. Empty when NF cannot list commands.
   * @param {{uuid: string, priority: number}[]} list
   */
  async function shadowedWrites(list) {
    const out = new Map();
    if (!list.length || !nf || !nf.commands || typeof nf.commands.list !== 'function') return out;
    let cmds;
    try { cmds = await nf.commands.list(); } catch (e) { log.debug('writeback: list commands failed', { error: e.message }); return out; }
    const mine = new Map(list.map((x) => [x.uuid, x]));
    for (const cmd of cmds || []) {
      if (!cmd || ourCommandIds.has(String(cmd.id))) continue;
      for (const aw of cmd.activeWrites || []) {
        const x = mine.get(aw.uuid);
        const prio = Number(aw.priority);
        if (!x || !(prio > 0) || !(prio < Number(x.priority))) continue;
        const cur = out.get(aw.uuid);
        if (!cur || prio < cur.priority) out.set(aw.uuid, { commandId: String(cmd.id), name: cmd.name || '', priority: prio, value: aw.value });
      }
    }
    return out;
  }

  function shadowMessage(priority, s) {
    return `written at priority ${priority}, but command ${s.name || s.commandId} holds priority ${s.priority} (value ${JSON.stringify(s.value)}); ours takes effect when it ends`;
  }

  /** A held write that was below another command: still below one, or now in effect? */
  async function recheckShadow(h) {
    const s = (await shadowedWrites([{ uuid: h.uuid, priority: h.priority }])).get(h.uuid);
    if (held.get(h.uuid) !== h) return;
    if (s) {
      h.shadowedBy = s.commandId;
      setState(h.device, h.point, h.uuid, 'overridden', shadowMessage(h.priority, s), { value: h.value });
      return;
    }
    delete h.shadowedBy;
    setState(h.device, h.point, h.uuid, 'applied', null, { value: h.value });
    addAudit({ action: 'override_ended', source: 'priority', device: h.device, point: h.point, uuid: h.uuid, value: h.value });
  }

  /**
   * A local override of a point we hold: another NF command wrote it (`source: command`), or its
   * value moved away from ours outside NF (`source: value`: a BMS front end or the controller
   * itself, which the command service never sees).
   * @param {any} h held write
   * @param {{source: 'command'|'value', value: any, commandId?: string, by: string}} info
   */
  async function handleOverride(h, info) {
    counters.overridden++;
    const pol = policyFor(h.p);
    const mode = pol.onLocalOverride || 'yield';
    addAudit({ action: 'local_override', mode, source: info.source, device: h.device, point: h.point, uuid: h.uuid, value: info.value, commandId: info.commandId });
    if (mode === 'yield') {
      await serialize(h.context, async () => {
        const c = contexts.get(h.context);
        if (held.get(h.uuid) !== h) return;
        held.delete(h.uuid);
        if (c) {
          try { await nf.commands.clear(c.id, [{ uuid: h.uuid, layer: h.layer, priority: h.priority }]); } catch (e) { log.warn('writeback: yield clear failed', { uuid: h.uuid, error: e.message }); }
        }
        await store.del(`writeback:last:${h.uuid}`);
        await persistHeld();
        setState(h.device, h.point, h.uuid, 'overridden', `overridden by ${info.by}; write released`, { value: h.value });
      });
    } else if (mode === 'reassert') {
      setState(h.device, h.point, h.uuid, 'overridden', `overridden by ${info.by}; reasserting`, { value: h.value });
      let after = 0;
      try { after = parseDuration(pol.reassertAfter) || 0; } catch (_) { after = 0; }
      if (reassertTimers.has(h.uuid)) clock.clearTimeout(reassertTimers.get(h.uuid));
      reassertTimers.set(h.uuid, clock.setTimeout(() => {
        reassertTimers.delete(h.uuid);
        if (held.get(h.uuid) !== h) return;
        const w = { point: h.p, uuid: h.uuid, device: h.device, target: h.point, value: h.value, reassert: true };
        processBatch([w], {}).catch((e) => log.warn('writeback: reassert failed', { uuid: h.uuid, error: e.message }));
      }, after));
    } else {
      setState(h.device, h.point, h.uuid, 'overridden', `overridden by ${info.by}`, { value: h.value });
    }
  }

  // ------------------------------------------ local override by value (outside NF)
  /** `overrideDetect`: which signals count as a local override (`command`, `value`). */
  function detectModes(pol) {
    const d = pol.overrideDetect === undefined || pol.overrideDetect === null ? ['command'] : pol.overrideDetect;
    return new Set(Array.isArray(d) ? d.map(String) : String(d).split(/[,\s|]+/).filter(Boolean));
  }

  function valueWatched() {
    return [...held.values()].filter((h) => detectModes(policyFor(h.p)).has('value'));
  }

  function sameValue(a, b, tol) {
    if (tol > 0 && typeof a !== 'boolean' && typeof b !== 'boolean') {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb)) return Math.abs(na - nb) <= tol;
    }
    return valuesEqual(a, b);
  }

  function ensureValueWatch() {
    if (valueTimer || !nf || !nf.points || typeof nf.points.latest !== 'function') return;
    if (!valueWatched().length) return;
    const every = options.overridePollMs ?? 15000;
    valueTimer = clock.setTimeout(async () => {
      valueTimer = null;
      try { await checkValues(); } catch (e) { log.warn('writeback: override value check failed', { error: e.message }); }
      ensureValueWatch();
    }, every);
  }

  /**
   * Compare the points we hold with their latest values. A held point is armed once its value
   * has matched ours (so a write that never landed is a confirm failure, not an override); an
   * armed point whose value then stays different for `overrideAfter` was changed outside NF.
   */
  async function checkValues() {
    const list = valueWatched();
    if (!list.length) return;
    let latest = {};
    try { latest = await nf.points.latest(list.map((h) => h.uuid)); } catch (e) { log.debug('writeback: latest values failed', { error: e.message }); return; }
    const now = clock.now();
    for (const h of list) {
      if (held.get(h.uuid) !== h) continue;
      const l = latest[h.uuid];
      if (!l || l.value === undefined || l.value === null) continue;
      if (typeof l.ts === 'number' && l.ts < h.ts) continue; // read before our write
      const pol = policyFor(h.p);
      const tol = Number(pol.overrideTolerance) || 0;
      if (sameValue(l.value, h.value, tol)) {
        h.seenApplied = true;
        h.divergedAt = null;
        if (h.valueOverride) {
          h.valueOverride = false;
          setState(h.device, h.point, h.uuid, 'applied', null, { value: h.value });
          addAudit({ action: 'override_ended', source: 'value', device: h.device, point: h.point, uuid: h.uuid, value: h.value });
        }
        continue;
      }
      if (!h.seenApplied || h.valueOverride) continue;
      if (h.divergedAt === null || h.divergedAt === undefined) h.divergedAt = now;
      let after = 60000;
      try { after = pol.overrideAfter === undefined ? 60000 : parseDuration(pol.overrideAfter) || 0; } catch (_) { after = 60000; }
      if (now - h.divergedAt < after) continue;
      h.valueOverride = true;
      await handleOverride(h, { source: 'value', value: l.value, by: `a change outside NF (value ${JSON.stringify(l.value)})` });
    }
  }

  // ---------------------------------------------------------------- writes
  async function prepare(w, ctx) {
    const p = w.point || (typeof api.resolvePoint === 'function' ? await api.resolvePoint(w.target, w.device) : null);
    const device = w.device ?? (p && p.device) ?? (ctx.t && ctx.t.device) ?? '';
    const point = w.target ?? (p && (p.externalName || p.name)) ?? w.uuid;
    const uuid = (p && p.uuid) || w.uuid;
    const out = { w, p, device: String(device), point: String(point), uuid };
    if (!p || !uuid) return Object.assign(out, { refuse: 'invalid', message: 'point not found' });
    const pol = policyFor(p);
    out.pol = pol;
    const tctx = Object.assign(baseCtx(ctx), { p, w, value: w.value, group: { key: out.device, device: out.device, asset: p.asset || {} } });
    out.tctx = tctx;
    if (readOnly) return Object.assign(out, { refuse: 'invalid', message: 'integration is read-only' });
    if (killed) return Object.assign(out, { refuse: 'invalid', message: 'writes are disabled (kill switch)' });
    const enabled = await evalField(pol.enabled, tctx);
    if (enabled === false || enabled === 'false' || enabled === 0) return Object.assign(out, { refuse: 'invalid', message: 'writes are disabled' });
    const allow = pol.allow === undefined ? p.writable : await evalField(pol.allow, tctx);
    if (!allow) return Object.assign(out, { refuse: 'invalid', message: p.writable ? 'write not allowed by policy' : 'point is not writable' });
    const rel = w.relinquish || w.value === null;
    if (rel) {
      const modes = relinquishModes(pol);
      if (modes.has('never') || (!modes.has('onNull') && !w.relinquish)) return Object.assign(out, { skip: 'relinquish disabled by policy' });
      out.relinquish = true;
    }
    const prio = w.priority !== undefined && w.priority !== null ? w.priority : await evalField(pol.priority, tctx);
    out.priority = Number(prio) || 16;
    const ctxType = pol.context || 'device';
    let name = await evalField(pol.contextName || CONTEXT_NAMES[ctxType] || CONTEXT_NAMES.device, tctx);
    if (ctxType === 'message') name = `${name}:${ctx.__wbMessage}`;
    out.context = String(name);
    out.contextType = ctxType;
    if (!out.relinquish) {
      try {
        out.life = await lifetimeOf(w.lifetime !== undefined ? w.lifetime : pol.lifetime, tctx);
      } catch (e) {
        return Object.assign(out, { refuse: 'invalid', message: `invalid lifetime: ${e.message}` });
      }
      if (out.life.kind === 'at' && out.life.at <= clock.now()) return Object.assign(out, { refuse: 'invalid', message: 'expiry time is in the past' });
    }
    return out;
  }

  function isDuplicate(x) {
    if (!x.pol.dedupe || x.w.reassert) return false;
    const h = held.get(x.uuid);
    if (!h || h.context !== x.context || h.priority !== x.priority || !valuesEqual(h.value, x.w.value)) return false;
    const c = contexts.get(x.context);
    if (!c || c.cmdExpiresAt <= clock.now()) return false;
    const st = states.get(stateKey(x.device, x.point));
    return !st || st.value_state === 'applied' || st.value_state === 'updating';
  }

  async function doRelinquish(x) {
    const h = held.get(x.uuid);
    if (reassertTimers.has(x.uuid)) { clock.clearTimeout(reassertTimers.get(x.uuid)); reassertTimers.delete(x.uuid); }
    if (h) {
      const c = contexts.get(h.context);
      held.delete(x.uuid);
      if (c) {
        try {
          const r = await nf.commands.clear(c.id, [{ uuid: h.uuid, layer: h.layer, priority: h.priority }]);
          if (r && r.errors && r.errors.length) log.debug('writeback: clear reported errors', { errors: r.errors });
        } catch (e) {
          if (!e.inactiveCommand) {
            held.set(x.uuid, h);
            setState(x.device, x.point, x.uuid, 'failure', `relinquish failed: ${e.message}`);
            addAudit({ action: 'relinquish', result: 'failure', device: x.device, point: x.point, uuid: x.uuid, message: e.message });
            return { uuid: x.uuid, device: x.device, point: x.point, value_state: 'failure', message: e.message };
          }
          contextExpired(c, 'lost');
        }
      }
      await store.del(`writeback:last:${x.uuid}`);
      await persistHeld();
    }
    counters.relinquished++;
    setState(x.device, x.point, x.uuid, null);
    addAudit({ action: 'relinquish', result: 'ok', device: x.device, point: x.point, uuid: x.uuid, reason: x.reason || 'onNull' });
    return { uuid: x.uuid, device: x.device, point: x.point, value_state: null, relinquished: true };
  }

  /** Write a group of prepared writes sharing one context. */
  async function writeGroup(list) {
    const first = list[0];
    const pol = first.pol;
    const life = list.reduce((acc, x) => (x.life && x.life.kind !== 'none' ? x.life : acc), first.life);
    const confirm = parseConfirm(pol.confirm);
    const results = [];
    let c;
    try {
      c = await ensureContext(first.context, life, first.contextType);
      await extendContext(c, life, pol);
    } catch (e) {
      const vs = e.invalid ? 'invalid' : 'failure';
      for (const x of list) {
        setState(x.device, x.point, x.uuid, vs, `command context: ${e.message}`, { value: x.w.value });
        addAudit({ action: 'write', result: vs, device: x.device, point: x.point, uuid: x.uuid, value: x.w.value, message: e.message });
        results.push({ uuid: x.uuid, device: x.device, point: x.point, value_state: vs, message: e.message });
      }
      counters.failed += list.length;
      return results;
    }
    if (confirm.mode !== 'none') for (const x of list) setState(x.device, x.point, x.uuid, 'updating', null, { value: x.w.value });

    // echo confirmation must listen before the write: the device may echo at once
    const echo = confirm.mode === 'echo' ? startEcho(list, confirm.ms) : null;
    const yieldMode = pol.onConflict === 'yield';
    const mkWrites = () => list.map((x) => ({
      uuid: x.uuid,
      layer: writeLayer !== undefined ? writeLayer : writeLayerFor(x.p),
      value: x.w.value,
      priority: x.priority,
      // Re-writing a slot we already hold must not trip the service's
      // exclusivity check (it counts our own value as a conflict).
      cancelOnConflict: yieldMode && !held.has(x.uuid),
    }));
    const writeAt = clock.now();
    let reply;
    try {
      reply = await nf.commands.write({ commandId: c.id, writes: mkWrites(), cancelOnConflict: false, cancelOnError: pol.onError === 'cancel' });
    } catch (e) {
      if (e.inactiveCommand) {
        contextExpired(c, 'lost');
        try {
          c = await ensureContext(first.context, life, first.contextType);
          reply = await nf.commands.write({ commandId: c.id, writes: mkWrites(), cancelOnConflict: false, cancelOnError: pol.onError === 'cancel' });
        } catch (e2) { e = e2; reply = null; }
      }
      if (!reply) {
        if (echo) echo.cancel();
        for (const x of list) {
          setState(x.device, x.point, x.uuid, 'failure', e.message, { value: x.w.value });
          addAudit({ action: 'write', result: 'failure', device: x.device, point: x.point, uuid: x.uuid, value: x.w.value, commandId: c && c.id, message: e.message });
          results.push({ uuid: x.uuid, device: x.device, point: x.point, value_state: 'failure', message: e.message });
        }
        counters.failed += list.length;
        return results;
      }
    }
    const errs = new Map(((reply && reply.errors) || []).map((er) => [er.uuid, er.message]));
    if (pol.onError === 'cancel' && errs.size) contextExpired(c, 'cancelled on error');
    const okList = [];
    for (const x of list) {
      const m = errs.get(x.uuid);
      if (m !== undefined && confirm.mode !== 'none') {
        const vs = /exclusiv|conflict/i.test(m) ? 'overridden' : 'failure';
        setState(x.device, x.point, x.uuid, vs, m, { value: x.w.value });
        addAudit({ action: 'write', result: vs, device: x.device, point: x.point, uuid: x.uuid, value: x.w.value, commandId: c.id, message: m });
        results.push({ uuid: x.uuid, device: x.device, point: x.point, value_state: vs, message: m });
        counters.failed++;
        if (echo) echo.drop(x.uuid);
        continue;
      }
      okList.push(x);
      held.set(x.uuid, { uuid: x.uuid, layer: mkWrites()[list.indexOf(x)].layer, value: x.w.value, priority: x.priority, context: x.context, device: x.device, point: x.point, p: x.p, ts: writeAt });
      counters.writes++;
      await store.set(`writeback:last:${x.uuid}`, { value: x.w.value, context: x.context, priority: x.priority, ts: writeAt });
    }
    await persistHeld();
    // stop tracking superseded message contexts (their commands expire on their own)
    for (const [n, oc] of [...contexts]) {
      if (oc.type !== 'message' || oc === c || [...held.values()].some((h) => h.context === n)) continue;
      if (oc.timer) clock.clearTimeout(oc.timer);
      contexts.delete(n);
    }
    if (okList.length) { ensureObserver(); ensureValueWatch(); } // even `hold` tracks overridden/applied transitions
    // another command holding the point at a higher priority keeps ours from taking effect
    const shadow = await shadowedWrites(okList);

    const finalize = (x, r) => {
      const s = shadow.get(x.uuid);
      const h = held.get(x.uuid);
      if (s && r.value_state === 'applied' && h) {
        h.shadowedBy = s.commandId;
        r = { value_state: 'overridden', message: shadowMessage(x.priority, s) };
      } else if (h && r.value_state === 'applied') delete h.shadowedBy;
      // a local override may already have moved the state on
      const cur = states.get(stateKey(x.device, x.point));
      if (cur && cur.value_state === 'overridden' && r.value_state === 'applied') {
        return { uuid: x.uuid, device: x.device, point: x.point, value_state: 'overridden', message: cur.status && cur.status.message };
      }
      if (r.value_state === 'failure') counters.failed++;
      setState(x.device, x.point, x.uuid, r.value_state, r.message, { value: x.w.value });
      addAudit({ action: x.w.reassert ? 'reassert' : 'write', result: r.value_state, device: x.device, point: x.point, uuid: x.uuid, value: x.w.value, priority: x.priority, commandId: c.id, context: x.context, message: r.message });
      // NF has not delivered it yet (scheduled, or retrying after device errors): keep watching
      if (r.pending) followPending(c, x, writeAt);
      return { uuid: x.uuid, device: x.device, point: x.point, value_state: r.value_state, message: r.message };
    };
    let inline = new Map();
    let rest = okList;
    if (confirm.mode === 'command_reply' && okList.length) {
      // Device errors inside a command do not fail Write; they surface as
      // pending writes in backoff on the command. Check once now.
      const { out } = await checkPending(c.id, okList, writeAt);
      for (const [u, r] of out) if (r.value_state !== 'updating') inline.set(u, r);
      rest = okList.filter((x) => !inline.has(x.uuid));
    } else if (confirm.mode === 'none') {
      for (const x of okList) inline.set(x.uuid, { value_state: 'applied' });
      rest = [];
    }
    for (const x of okList) if (inline.has(x.uuid)) results.push(finalize(x, inline.get(x.uuid)));
    const finish = async () => {
      const outcome = confirm.mode === 'command_reply' ? await pollPending(c.id, rest, writeAt) : await confirmWrites(rest, confirm, writeAt, echo, c.id);
      return rest.map((x) => finalize(x, outcome.get(x.uuid) || { value_state: 'applied' }));
    };
    if (!rest.length) { if (echo) echo.stop(); return results; }
    if (awaitConfirm) results.push(...(await finish()));
    else {
      for (const x of rest) results.push({ uuid: x.uuid, device: x.device, point: x.point, value_state: 'updating' });
      finish().catch((e) => log.warn('writeback: confirmation failed', { error: e.message }));
    }
    return results;
  }

  /**
   * One look at the command's pending writes: gone = applied, BACKOFF = failure, SCHEDULED =
   * updating. Both pending outcomes carry `pending: true`: NF has not delivered the write and
   * may still do so. When the command cannot be read, nothing is decided and `found` is
   * false; `lookupFailed` tells a failed lookup (try again later) from an ended command.
   * A failure message says what NF could not do and, from the point's latest error since
   * `since`, what the device reported (lib/nf/describe-error.js).
   */
  async function checkPending(commandId, list, since) {
    const out = new Map();
    let cmd = null;
    try { cmd = await nf.commands.get({ id: commandId }); } catch (e) {
      log.debug('writeback: command lookup failed', { error: e.message });
      return { out, found: false, lookupFailed: true };
    }
    if (!cmd) return { out, found: false };
    const pend = new Map();
    for (const p of (Array.isArray(cmd.pendingWrites) ? cmd.pendingWrites : [])) pend.set(p.uuid, p);
    const backoff = list.filter((x) => pend.has(x.uuid) && pend.get(x.uuid).status === 'BACKOFF').map((x) => x.uuid);
    let latest = {};
    if (backoff.length && nf.points && typeof nf.points.latest === 'function') {
      try { latest = (await nf.points.latest(backoff)) || {}; } catch (e) { latest = {}; }
    }
    for (const x of list) {
      const p = pend.get(x.uuid);
      if (!p) out.set(x.uuid, { value_state: 'applied' });
      else if (p.status === 'BACKOFF') {
        const st = latest[x.uuid] && latest[x.uuid].status;
        const fresh = st && st.error && (since === undefined || st.errorTs === undefined || st.errorTs === null || st.errorTs >= since);
        out.set(x.uuid, { value_state: 'failure', message: pendingWriteMessage({ error: p.error, attempts: p.attempts, deviceError: fresh ? st.error : null }), pending: true });
      } else out.set(x.uuid, { value_state: 'updating', message: PENDING_MSG, pending: true });
    }
    return { out, found: true };
  }

  async function pollPending(commandId, list, since) {
    const out = new Map();
    const windowMs = options.pendingWindowMs ?? 3000;
    const step = 250;
    let left = list;
    for (let waited = 0; left.length && waited < windowMs; waited += step) {
      await new Promise((r) => clock.setTimeout(r, step));
      const { out: got } = await checkPending(commandId, left, since);
      for (const [u, r] of got) if (r.value_state !== 'updating') out.set(u, r);
      left = left.filter((x) => !out.has(x.uuid));
    }
    // still scheduled after the window: accepted by the service, not delivered yet.
    // It stays `updating` and is followed until NF delivers it (followPending).
    for (const x of left) out.set(x.uuid, { value_state: 'updating', message: PENDING_MSG, pending: true });
    return out;
  }

  /**
   * Follow a write NF has accepted but not delivered (a pending write) every
   * `pendingRecheckMs`, until it is delivered (`applied`), NF gives up retrying it, the command
   * ends, or a newer write or a release replaces it. `updating` can become `failure` or
   * `applied`, and `failure` can become `applied` when a retry succeeds; nothing goes back to
   * `updating`. An `overridden` state is left to the override logic.
   */
  function followPending(c, x, writeAt) {
    const every = options.pendingRecheckMs ?? 15000;
    const prev = pendingTimers.get(x.uuid);
    if (prev) clock.clearTimeout(prev);
    const schedule = () => {
      pendingTimers.set(x.uuid, clock.setTimeout(() => {
        pendingTimers.delete(x.uuid);
        tick().catch((e) => log.warn('writeback: pending write check failed', { error: e.message }));
      }, every));
    };
    const transition = (next, message) => {
      if (next === 'failure') counters.failed++;
      setState(x.device, x.point, x.uuid, next, message, { value: x.w.value });
      addAudit({ action: 'delivery', result: next, device: x.device, point: x.point, uuid: x.uuid, value: x.w.value, priority: x.priority, commandId: c.id, context: x.context, message });
    };
    const tick = async () => {
      const h = held.get(x.uuid);
      if (!h || h.ts !== writeAt || h.context !== x.context) return; // replaced or released
      const cur = states.get(stateKey(x.device, x.point));
      const { out, found, lookupFailed } = await checkPending(c.id, [x], writeAt);
      if (lookupFailed) { schedule(); return; }
      if (!found) {
        if (cur && cur.value_state === 'updating') transition('failure', 'the command ended before NF delivered the write');
        return;
      }
      const r = out.get(x.uuid);
      if (cur && cur.value_state !== 'overridden' && r.value_state !== 'updating' && r.value_state !== cur.value_state) {
        transition(r.value_state, r.message);
      }
      if (r.pending) schedule();
    };
    schedule();
  }

  function startEcho(list, ms) {
    const want = new Map(list.map((x) => [x.uuid, x.w.value]));
    const seen = new Set();
    let resolveAll;
    const done = new Promise((r) => { resolveAll = r; });
    const check = () => { if ([...want.keys()].every((u) => seen.has(u))) resolveAll(); };
    const handle = nf.points.observe({ uuids: [...want.keys()] }, (u) => {
      if (want.has(u.uuid) && valuesEqual(u.value, want.get(u.uuid))) { seen.add(u.uuid); check(); }
    });
    const timer = clock.setTimeout(() => resolveAll(), ms);
    return {
      seen, want, done,
      drop(uuid) { want.delete(uuid); check(); },
      cancel() { clock.clearTimeout(timer); handle.stop(); resolveAll(); },
      stop() { clock.clearTimeout(timer); handle.stop(); },
    };
  }

  async function confirmWrites(list, confirm, writeAt, echo, commandId) {
    const out = new Map();
    if (!list.length) { if (echo) echo.stop(); return out; }
    if (confirm.mode === 'echo') {
      await echo.done;
      echo.stop();
      let latest = {};
      const missing = list.filter((x) => !echo.seen.has(x.uuid)).map((x) => x.uuid);
      if (missing.length) { try { latest = await nf.points.latest(missing); } catch (_) { latest = {}; } }
      for (const x of list) {
        const ok = echo.seen.has(x.uuid) || (latest[x.uuid] && valuesEqual(latest[x.uuid].value, x.w.value));
        out.set(x.uuid, ok ? { value_state: 'applied' } : { value_state: 'failure', message: `value not confirmed within ${confirm.ms} ms` });
      }
      return out;
    }
    if (confirm.mode === 'point_error_window') {
      await new Promise((r) => clock.setTimeout(r, confirm.ms));
      let latest = {};
      try { latest = await nf.points.latest(list.map((x) => x.uuid)); } catch (e) { latest = {}; }
      // A device error can reach the point after the window (NF retries with backoff), so
      // the command's pending writes decide too: a write NF has not delivered is not applied.
      const { out: pend, found } = commandId !== undefined ? await checkPending(commandId, list, writeAt) : { out: new Map(), found: false };
      for (const x of list) {
        const l = latest[x.uuid];
        const st = l && l.status;
        const failed = st && st.error && (st.errorTs === undefined || st.errorTs === null || st.errorTs >= writeAt);
        const p = found ? pend.get(x.uuid) : null;
        if (failed && p && p.pending && p.value_state === 'failure') out.set(x.uuid, p); // NF's step + the device error
        else if (failed) out.set(x.uuid, { value_state: 'failure', message: `device reports: ${describeDeviceError(st.error)}`, pending: !!(p && p.pending) });
        else if (p && p.pending) out.set(x.uuid, p);
        else out.set(x.uuid, { value_state: 'applied' });
      }
      return out;
    }
    for (const x of list) out.set(x.uuid, { value_state: 'applied' });
    return out;
  }

  async function processBatch(writes, ctx) {
    const prepared = [];
    for (const w of writes) {
      try {
        prepared.push(await prepare(w, ctx));
      } catch (e) {
        prepared.push({ w, device: String(w.device ?? ''), point: String(w.target ?? ''), uuid: w.uuid, refuse: 'invalid', message: e.message });
      }
    }
    const results = [];
    const groups = new Map();
    for (const x of prepared) {
      if (x.refuse) {
        counters.refused++;
        setState(x.device, x.point, x.uuid, x.refuse, x.message, { value: x.w.value });
        addAudit({ action: 'refused', result: x.refuse, device: x.device, point: x.point, uuid: x.uuid, value: x.w.value, message: x.message });
        results.push({ uuid: x.uuid, device: x.device, point: x.point, value_state: x.refuse, message: x.message });
        continue;
      }
      if (x.skip) { results.push({ uuid: x.uuid, device: x.device, point: x.point, skipped: x.skip }); continue; }
      if (x.relinquish) {
        results.push(await serialize(x.context, () => doRelinquish(x)));
        continue;
      }
      if (isDuplicate(x)) {
        counters.deduped++;
        // the value is unchanged, but the message still refreshes the lifetime
        // (UDMI: a new set_value_expiry; Electracom: TTL refresh)
        const c = contexts.get(x.context);
        try { if (c) await serialize(x.context, () => extendContext(c, x.life, x.pol)); } catch (e) { log.warn('writeback: extend failed', { error: e.message }); }
        results.push({ uuid: x.uuid, device: x.device, point: x.point, value_state: 'applied', deduped: true });
        continue;
      }
      if (!groups.has(x.context)) groups.set(x.context, []);
      groups.get(x.context).push(x);
    }
    for (const [name, list] of groups) {
      results.push(...(await serialize(name, () => writeGroup(list))));
    }
    // report in input order
    const order = new Map();
    prepared.forEach((x, i) => { const k = `${x.device}\u0000${x.uuid}`; if (!order.has(k)) order.set(k, i); });
    const idx = (r) => order.get(`${r.device}\u0000${r.uuid}`) ?? Infinity;
    return results.sort((a, b) => idx(a) - idx(b));
  }

  async function releaseAll(reason) {
    for (const c of [...contexts.values()]) {
      try { await nf.commands.cancel(c.id); } catch (e) { log.warn('writeback: cancel failed', { context: c.name, error: e.message }); }
      contextExpired(c, reason);
    }
    addAudit({ action: 'release_all', reason });
  }

  function setEnabled(enabled, { release = true } = {}) {
    killed = !enabled;
    addAudit({ action: enabled ? 'enabled' : 'disabled' });
    if (!enabled && release) return releaseAll('kill switch');
    return Promise.resolve();
  }

  function fullDocumentRoute(route, ctx) {
    if (ctx && ctx.fullDocument !== undefined) return !!ctx.fullDocument;
    if (route && route.fullDocument !== undefined) return !!route.fullDocument;
    const fd = options.fullDocument;
    if (Array.isArray(fd)) return !!route && fd.includes(route.name);
    return !!fd;
  }

  // ------------------------------------------------------------ instance
  return {
    async start() {
      const h = (await store.get('writeback:held')) || {};
      const cs = (await store.get('writeback:contexts')) || {};
      const now = clock.now();
      for (const [n, c] of Object.entries(cs)) {
        if (!c || !c.id || (c.cmdExpiresAt && c.cmdExpiresAt <= now)) continue;
        const rec = { name: n, id: String(c.id), target: c.target ?? null, cmdExpiresAt: c.cmdExpiresAt, persistent: !!c.persistent, timer: null };
        contexts.set(n, rec);
        ourCommandIds.add(rec.id);
        armContext(rec);
      }
      for (const [u, x] of Object.entries(h)) {
        if (!contexts.has(x.context)) continue;
        held.set(u, Object.assign({}, x, { p: { uuid: u, layer: x.layer, map: {} } }));
      }
      // Contexts kept alive without an expiry take the lifetime configured now (e.g. relinquish_after
      // changed from 0 to 30m): otherwise their writes would never be released. Only that direction:
      // a finite lifetime is never lengthened here. A lifetime that needs the message counts as none.
      if ([...contexts.values()].some((c) => c.target === null)) {
        let life = { kind: 'none' };
        try { life = await lifetimeOf(basePolicy.lifetime, baseCtx({})); } catch (_) { life = { kind: 'none' }; }
        const target = life.kind === 'none' ? null : targetFrom(life);
        if (target !== null) {
          for (const c of contexts.values()) {
            if (c.target !== null || c.type === 'message') continue;
            c.target = target;
            c.persistent = false;
            if (target < c.cmdExpiresAt) {
              try { const r = await nf.commands.extend(c.id, target); c.cmdExpiresAt = (r && r.expiresAt) || target; } catch (e) { log.warn('writeback: could not shorten context', { context: c.name, error: e.message }); }
            }
            armContext(c);
            addAudit({ action: 'context_lifetime', context: c.name, commandId: c.id, expiresAt: c.target });
          }
          await persistContexts();
        }
      }
      if (held.size) { ensureObserver(); ensureValueWatch(); }
      if (typeof api.on === 'function') {
        offs.push(api.on('writeback.enable', (d) => setEnabled(!(d && d.enabled === false), { release: !(d && d.release === false) })));
        offs.push(api.on('writeback.disable', (d) => setEnabled(false, { release: !(d && d.release === false) })));
        // release every held write but keep accepting new ones (e.g. Sparkplug primary host offline)
        offs.push(api.on('writeback.release', (d) => { addAudit({ action: 'released', reason: (d && d.reason) || 'writeback.release' }); return releaseAll((d && d.reason) || 'writeback.release'); }));
      }
      // `enabled` may be a template (UDMI: "{{ params.writeback_enabled = true }}"). Evaluated
      // without a point; a template that needs one and fails counts as not disabled.
      if (typeof basePolicy.enabled === 'string' && basePolicy.enabled.includes('{{')) {
        let en;
        try { en = await evalField(basePolicy.enabled, baseCtx({})); } catch (_) { en = undefined; }
        policyDisabled = en === false || en === 'false' || en === 0;
      }
      if (policyDisabled && basePolicy.releaseOnDisable !== false && contexts.size) await releaseAll('disabled');
    },
    async stop() {
      for (const c of contexts.values()) if (c.timer) { clock.clearTimeout(c.timer); c.timer = null; }
      for (const t of reassertTimers.values()) clock.clearTimeout(t);
      reassertTimers.clear();
      for (const t of pendingTimers.values()) clock.clearTimeout(t);
      pendingTimers.clear();
      if (disconnectTimer) { clock.clearTimeout(disconnectTimer); disconnectTimer = null; }
      if (actionObserver) { actionObserver.stop(); actionObserver = null; }
      if (valueTimer) { clock.clearTimeout(valueTimer); valueTimer = null; }
      for (const off of offs) if (typeof off === 'function') off();
    },
    async onConnect() {
      if (disconnectTimer) { clock.clearTimeout(disconnectTimer); disconnectTimer = null; addAudit({ action: 'reconnected_before_release' }); }
    },
    async onDisconnect(reason) {
      const od = String(basePolicy.onDisconnect || 'keep');
      if (od === 'keep' || !contexts.size) return;
      if (od === 'release') { await releaseAll(`disconnected: ${reason || ''}`.trim()); return; }
      const m = /^release_after:(.+)$/.exec(od);
      if (m) {
        let ms = 0;
        try { ms = parseDuration(m[1]) || 0; } catch (_) { ms = 0; }
        if (disconnectTimer) clock.clearTimeout(disconnectTimer);
        disconnectTimer = clock.setTimeout(() => { disconnectTimer = null; releaseAll('disconnected (grace period over)').catch(() => {}); }, ms);
      }
    },
    async onWrites(writes, ctx = {}) {
      if (!Array.isArray(writes) || !writes.length) return { handled: true, results: [] };
      messageSeq++;
      const c = Object.assign({}, ctx, { __wbMessage: messageSeq });
      const results = await processBatch(writes, c);
      const errors = results.filter((r) => r.value_state === 'invalid' || r.value_state === 'failure')
        .map((r) => ({ uuid: r.uuid, target: r.point, device: r.device, message: r.message }));
      return { handled: true, results, errors };
    },
    async afterInbound(route, ctx = {}, result = {}) {
      const device = ctx.t && ctx.t.device;
      for (const e of result.errors || []) {
        if (e.target !== undefined && /unknown write target|no target/.test(e.message || '')) {
          setState(String(device ?? ''), String(e.target), undefined, 'invalid', 'point not found');
          addAudit({ action: 'refused', result: 'invalid', device, point: e.target, message: e.message });
        }
      }
      if (!fullDocumentRoute(route, ctx)) return;
      const writes = result.writes || [];
      const devs = new Set(writes.map((w) => String(w.device ?? (w.point && w.point.device) ?? '')));
      if (ctx.fullDocumentDevice !== undefined) devs.add(String(ctx.fullDocumentDevice));
      else if (device !== undefined) devs.add(String(device));
      const present = new Set(writes.map((w) => w.uuid || (w.point && w.point.uuid)));
      for (const [u, h] of [...held]) {
        if (!devs.has(String(h.device)) || present.has(u)) continue;
        const pol = policyFor(h.p);
        if (!relinquishModes(pol).has('onAbsent')) continue;
        await serialize(h.context, () => doRelinquish({ uuid: u, device: h.device, point: h.point, reason: 'onAbsent' }));
      }
    },
    vars() {
      const points = {};
      for (const [k, s] of states) {
        const [d, p] = k.split('\u0000');
        (points[d] || (points[d] = {}))[p] = { value_state: s.value_state, status: s.status || undefined };
      }
      return {
        writeback: {
          value_state: (device, point) => { const s = states.get(stateKey(device, point)); return s ? s.value_state : undefined; },
          status: (device, point) => { const s = states.get(stateKey(device, point)); return s && s.status ? s.status : undefined; },
          etag: (device) => etags.get(String(device ?? '')) || '00000000',
          points,
          etags: Object.fromEntries(etags),
        },
      };
    },
    functions() {
      return {
        wbValueState: (device, point) => { const s = states.get(stateKey(device, point)); return s ? s.value_state : undefined; },
        wbStatus: (device, point) => { const s = states.get(stateKey(device, point)); return s && s.status ? s.status : undefined; },
        wbEtag: (device) => etags.get(String(device ?? '')) || '00000000',
      };
    },
    /**
     * Dry run (Preview): the decision this behavior would take for one write record, from the
     * same checks as a real write (read-only, kill switch, enabled, allow, relinquish policy,
     * priority, context, lifetime). Nothing is written.
     */
    async previewWrite(w, ctx = {}) {
      const x = await prepare(w, Object.assign({ t: { device: w.device } }, ctx));
      if (x.refuse) return { refused: x.message };
      if (x.skip) return { refused: `skipped: ${x.skip}` };
      const out = { priority: x.priority, relinquish: !!x.relinquish, context: x.context };
      if (x.life && x.life.kind === 'duration') out.lifetimeMs = x.life.ms;
      else if (x.life && x.life.kind === 'at') out.lifetimeMs = Math.max(0, x.life.at - clock.now());
      return out;
    },
    setEnabled,
    releaseAll,
    held: () => [...held.values()].map((h) => ({ uuid: h.uuid, value: h.value, priority: h.priority, context: h.context, device: h.device, point: h.point })),
    state: (device, point) => states.get(stateKey(device, point)) || null,
    audit: () => audit.slice(),
    status() {
      return {
        enabled: !killed && !policyDisabled,
        readOnly,
        policy: Object.fromEntries(Object.entries(basePolicy).filter(([, v]) => typeof v !== 'function')),
        contexts: [...contexts.values()].map((c) => ({ name: c.name, id: c.id, expiresAt: c.cmdExpiresAt, target: c.target, persistent: c.persistent })),
        held: held.size,
        counters: { ...counters },
        audit: audit.slice(-50),
      };
    },
  };
}

function memoryStore() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, v); },
    async del(k) { m.delete(k); },
    keys(prefix) { return [...m.keys()].filter((k) => k.startsWith(prefix || '')); },
  };
}

module.exports = { name: 'writeback', roles: ['edge'], optionsSchema, create, DEFAULT_POLICY, mergePolicy };
