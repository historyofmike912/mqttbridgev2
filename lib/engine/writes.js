'use strict';
/**
 * Engine-side write handling used when no behavior claims the writes (`onWrites` returned no
 * `{handled: true}`):
 * - applyWritePolicy: inbound MQTT writes (edge) → NF command service, following format §8 and
 *   the internals "Write policy → command service" table (the subset that needs no background
 *   state: enabled/allow/priority/context/lifetime/extendOnWrite/onConflict/onError/relinquish/dedupe).
 * - publishHostWrites: NF writes to ingested points (host) → render `roles.host.writes` and publish,
 *   with `confirm: none | echo`.
 * The `writeback` and `outbound_writes` behaviors replace these with the full state machines.
 */
const { isPlainObject, parseDuration, sameValue, errMessage, codedError } = require('./util');
const { DEFAULT_POLICY, CONTEXT_NAMES, writeLayerFor } = require('../behaviors/write-policy-defaults');

/**
 * Merge write policies; most specific last.
 * @param  {...any} levels
 */
function mergePolicy(...levels) {
  const out = {};
  for (const l of levels) if (isPlainObject(l)) Object.assign(out, l);
  return out;
}

/**
 * @param {any} env Integration
 * @param {any} v policy value (maybe a template string)
 * @param {any} ctx
 */
async function evalPolicy(env, v, ctx) {
  if (typeof v !== 'string' || !v.includes('{{')) return v;
  return env.compiledValue(v).evaluate(ctx);
}

/** @param {any} v @param {number} now */
function lifetimeMs(v, now) {
  if (v === undefined || v === null || v === 'none' || v === '') return undefined;
  if (typeof v === 'number') return v; // ms when coming from an expression
  if (/^\d{4}-\d\d-\d\d/.test(String(v))) {
    const t = Date.parse(String(v));
    return Number.isNaN(t) ? undefined : Math.max(0, t - now);
  }
  return parseDuration(v);
}

/**
 * @param {any} env Integration
 * @param {any[]} writes  [{point, value, priority, relinquish, device, lifetime}]
 * @param {any} ctx
 * @returns {Promise<{uuid: string, message: string}[]>} errors
 */
/**
 * The policy decision for one write, without side effects: throws E_READONLY / E_DISABLED /
 * E_DENIED when the write is refused; `skip` is set when the policy drops it silently.
 * @param {any} env Integration @param {any} w @param {any} ctx @param {any} base @param {number} now
 */
async function decideWrite(env, w, ctx, base, now) {
  const p = w.point || {};
  if (env.config.readOnly) throw codedError('E_READONLY', 'integration is read-only');
  const mapPol = p.map && typeof p.map.writePolicy === 'string' ? safeJson(p.map.writePolicy) : p.map && p.map.writePolicy;
  const pol = mergePolicy(DEFAULT_POLICY, env.compiled.writePolicy, env.config.writePolicy, mapPol);
  const wctx = Object.assign({}, base, ctx && ctx.t ? { t: ctx.t } : {}, { p, w, value: w.value, group: { key: w.device ?? p.device, device: w.device ?? p.device, asset: p.asset || {} } });
  const enabled = typeof pol.enabled === 'string' ? await evalPolicy(env, pol.enabled, wctx) : pol.enabled;
  if (enabled === false || enabled === 'false' || enabled === 0) throw codedError('E_DISABLED', 'writes are disabled by policy');
  // default allow: p.writable
  const ok = pol.allow !== undefined ? await evalPolicy(env, pol.allow, wctx) : p.writable !== false;
  if (!ok) throw codedError('E_DENIED', 'write not allowed by policy');
  const priority = w.priority !== undefined ? w.priority : await evalPolicy(env, pol.priority, wctx);
  let name = pol.contextName !== undefined ? await evalPolicy(env, pol.contextName, wctx) : undefined;
  if (!name) {
    const c = pol.context || 'device';
    name = await evalPolicy(env, CONTEXT_NAMES[c] || CONTEXT_NAMES.device, wctx);
    if (c === 'message') name = `${name}:${now}`;
  }
  const lifetime = w.lifetime !== undefined ? w.lifetime : await evalPolicy(env, pol.lifetime, wctx);
  const durationMs = lifetimeMs(lifetime, now);
  const relinquishModes = [].concat(pol.relinquish || 'onNull');
  const relinquish = w.relinquish || (w.value === null && relinquishModes.includes('onNull'));
  const skip = relinquish && relinquishModes.includes('never') ? 'relinquish disabled by policy' : undefined;
  return { p, pol, priority, name, durationMs, relinquish, skip };
}

/**
 * Dry run of the policy for one write (Preview): what would happen, nothing is written.
 * @param {any} env Integration @param {any} w @param {any} [ctx]
 * @returns {Promise<{refused?: string, priority?: number, relinquish?: boolean, context?: string, lifetimeMs?: number}>}
 */
async function checkWritePolicy(env, w, ctx) {
  const now = env.clock.now();
  try {
    const d = await decideWrite(env, w, ctx, await env.baseContext(), now);
    if (d.skip) return { refused: `skipped: ${d.skip}` };
    return { priority: d.priority === undefined || d.priority === null ? undefined : Number(d.priority), relinquish: !!d.relinquish, context: d.name, lifetimeMs: d.durationMs };
  } catch (e) {
    return { refused: errMessage(e) };
  }
}

async function applyWritePolicy(env, writes, ctx) {
  const errors = [];
  const now = env.clock.now();
  const base = await env.baseContext();
  /** @type {Map<string, {pol: any, durationMs: number|undefined, items: any[]}>} */
  const byContext = new Map();
  for (const w of writes) {
    const p = w.point || {};
    try {
      const { pol, priority, name, durationMs, relinquish, skip } = await decideWrite(env, w, ctx, base, now);
      if (skip) continue;
      if (pol.dedupe !== false && !relinquish) {
        const last = env.writeLast.get(p.uuid);
        if (last !== undefined && sameValue(last, w.value)) continue;
      }
      if (!byContext.has(name)) byContext.set(name, { pol, durationMs, items: [] });
      byContext.get(name).items.push({ w, p, priority: priority === undefined || priority === null ? undefined : Number(priority), relinquish });
    } catch (e) {
      errors.push({ uuid: p.uuid, message: errMessage(e) });
    }
  }

  for (const [name, group] of byContext) {
    const { pol, durationMs, items } = group;
    try {
      const cmd = await commandFor(env, name, durationMs, pol);
      const writesOut = items.filter((i) => !i.relinquish).map((i) => ({ uuid: i.p.uuid, layer: writeLayerFor(i.p), value: i.w.value, priority: i.priority }));
      const clears = items.filter((i) => i.relinquish).map((i) => ({ uuid: i.p.uuid, priority: i.priority }));
      if (writesOut.length) {
        const r = await env.nf.commands.write({
          commandId: cmd.id,
          writes: writesOut,
          cancelOnConflict: pol.onConflict === 'yield', // default hold: the service counts our own value as a conflict
          cancelOnError: pol.onError === 'cancel',
        });
        const failed = new Set();
        for (const e of (r && r.errors) || []) {
          failed.add(e.uuid);
          errors.push({ uuid: e.uuid, message: e.message || 'write failed' });
        }
        for (const wo of writesOut) if (!failed.has(wo.uuid)) env.writeLast.set(wo.uuid, wo.value);
      }
      if (clears.length) {
        await env.nf.commands.clear(cmd.id, clears);
        for (const c of clears) env.writeLast.delete(c.uuid);
      }
      if (durationMs && pol.extendOnWrite !== false && cmd.adopted) {
        await env.nf.commands.extend(cmd.id, env.clock.now() + durationMs);
      }
    } catch (e) {
      for (const i of items) errors.push({ uuid: i.p.uuid, message: errMessage(e) });
    }
  }
  return errors;
}

/** @param {string} s */
function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * Start (or adopt) the command for a context name.
 * @param {any} env @param {string} name @param {number|undefined} durationMs @param {any} pol
 */
async function commandFor(env, name, durationMs, pol) {
  const cached = env.commandCache.get(name);
  const now = env.clock.now();
  if (cached && (!cached.expiresAt || cached.expiresAt > now)) return Object.assign({ adopted: true }, cached);
  const r = await env.nf.commands.start(durationMs ? { name, durationMs } : { name });
  const rec = { id: r.id, expiresAt: r.expiresAt ? Number(new Date(r.expiresAt)) || r.expiresAt : undefined };
  env.commandCache.set(name, rec);
  return Object.assign({ adopted: false }, rec);
}

/**
 * Host role: NF writes → render `roles.host.writes` and publish (no outbound_writes behavior).
 * @param {any} env Integration
 * @param {any[]} writes [{point, value, priority, relinquish}]
 * @returns {Promise<{uuid: string, message: string}[]>} errors
 */
async function publishHostWrites(env, writes) {
  const spec = env.compiled.writes;
  const errors = [];
  if (!spec) return writes.map((w) => ({ uuid: w.point.uuid, message: 'protocol has no host writes definition' }));
  if (spec.document && !spec.topic) return writes.map((w) => ({ uuid: w.point.uuid, message: 'document writes require the document/outbound_writes behaviors' }));
  if (env.config.readOnly) return writes.map((w) => ({ uuid: w.point.uuid, message: 'integration is read-only' }));
  const base = await env.baseContext();
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const w of writes) {
    let key = '';
    if (spec.group) {
      try {
        const k = await spec.group.evaluate(Object.assign({}, base, { w, p: w.point }));
        key = k === undefined || k === null ? '' : String(k);
      } catch (e) {
        errors.push({ uuid: w.point.uuid, message: `group: ${errMessage(e)}` });
        continue;
      }
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(w);
  }
  const confirm = normalizeConfirm(spec.confirm);
  for (const [key, ws] of groups) {
    try {
      const waits = confirm.mode === 'echo' ? ws.map((w) => env.waitForEcho(w.point.uuid, w.value, confirm.timeoutMs)) : [];
      await env.exporter.publishWrites({ group: { key, device: key }, writes: ws, trigger: 'write' });
      const results = await Promise.allSettled(waits);
      results.forEach((r, i) => {
        if (r.status === 'rejected') errors.push({ uuid: ws[i].point.uuid, message: errMessage(r.reason) });
      });
    } catch (e) {
      for (const w of ws) errors.push({ uuid: w.point.uuid, message: errMessage(e) });
    }
  }
  return errors;
}

/** @param {any} c */
function normalizeConfirm(c) {
  if (!c) return { mode: 'none', timeoutMs: 0 };
  let mode;
  let ms;
  if (typeof c === 'string') {
    const [m, d] = c.split(':');
    mode = m;
    ms = parseDuration(d || '10s');
  } else {
    mode = c.mode || 'none';
    ms = parseDuration(c.timeout || '10s');
  }
  // The command service's HTTP driver client times out at 60 s; stay well inside it.
  return { mode, timeoutMs: Math.min(ms || 10000, MAX_CONFIRM_MS) };
}

const MAX_CONFIRM_MS = 45000;

module.exports = { applyWritePolicy, checkWritePolicy, publishHostWrites, mergePolicy, lifetimeMs, normalizeConfirm, MAX_CONFIRM_MS };
