'use strict';
/**
 * Fixture runner (format §11). Each fixture runs through a real Integration with the in-memory
 * NF fake and a recording connection:
 *  - `given` seeds the integration store (behavior state keyed by behavior name, `captured`, …);
 *  - inbound fixtures encode `inbound.payload` with the route codec (or take `payload_b64`) and
 *    feed it through the router;
 *  - outbound fixtures render `route` with the synthetic `context` (group, points, now, trigger,
 *    event, partial);
 *  - host write fixtures (extension): `driverWrites: [{point, value, priority}]` go through the
 *    host write path, and `expect.publishes` checks what was sent.
 * `expect` is subset-matched (`exact: true` for exact); numbers compare with 1e-9 tolerance;
 * an explicitly empty array means "none". Validation rules run on every rendered message.
 */
const { Integration } = require('./integration');
const { RecordingConnection } = require('./recording-connection');
const { JsonStore } = require('./store');
const { normalizeView } = require('./exporter');
const { resolveDeps } = require('./deps');
const { definitionOf } = require('./compile');
const { errMessage, isPlainObject, nullLog, parseDuration } = require('./util');

const DEFAULT_NOW = 1728400000000;
const FIXTURE_TIMEOUT_MS = 20000;

/**
 * Real-time guard: a fixture waiting on something the manual clock never fires would otherwise
 * leave the event loop empty and let the process exit silently with code 0.
 * @template T @param {Promise<T>} p @param {number} ms @param {string} name @returns {Promise<T>}
 */
function watchdog(p, ms, name) {
  let t;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`fixture ${name} did not finish within ${ms} ms (unresolved wait)`)), ms); }),
  ]);
}

/**
 * @param {any} compiled  CompiledProtocol (or definition)
 * @param {{deps?: any, nf?: (clock: any) => any, log?: any, fixtures?: any[], only?: string[], behaviors?: any, withActual?: boolean}} [opts]
 *   `withActual` adds `actual` to each result: what the fixture produced (messages, points,
 *   writes, …), for editors that show it next to the expectation.
 * @returns {Promise<{name: string, ok: boolean, diff: string[], errors: string[], actual?: any}[]>}
 */
async function runFixtures(compiled, opts = {}) {
  const def = definitionOf(compiled);
  const fixtures = opts.fixtures || def.fixtures || [];
  const deps = resolveDeps(Object.assign({}, (opts.deps && opts.deps.overrides) || opts.deps || {}, opts.behaviors ? { behaviors: opts.behaviors } : {}));
  const results = [];
  for (let i = 0; i < fixtures.length; i++) {
    const fx = fixtures[i];
    const name = fx.name || `fixture${i}`;
    if (opts.only && !opts.only.includes(name)) continue;
    try {
      results.push(Object.assign({ name, role: fx.role, route: fx.route }, await watchdog(runOne(compiled, def, fx, deps, opts), opts.timeoutMs || FIXTURE_TIMEOUT_MS, name)));
    } catch (e) {
      results.push({ name, role: fx.role, route: fx.route, ok: false, diff: [], errors: [errMessage(e)] });
    }
  }
  return results;
}

/** Manual clock for fixtures (falls back to a frozen clock when lib/clock lacks one). @param {number} now */
function fixtureClock(now) {
  try {
    const c = require('../clock');
    if (typeof c.createManualClock === 'function') return c.createManualClock(now);
  } catch { /* fall through */ }
  let t = now;
  return { now: () => t, set: (v) => { t = v; }, advance: (ms) => { t += ms; }, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
}

/**
 * @param {any} compiled @param {any} def @param {any} fx @param {any} deps @param {any} opts
 */
async function runOne(compiled, def, fx, deps, opts) {
  const role = fx.role || (fx.context ? 'edge' : def.roles && def.roles.host ? 'host' : 'edge');
  const now = Number((fx.context && fx.context.now) ?? fx.now ?? DEFAULT_NOW);
  const clock = fixtureClock(now);
  const nf = opts.nf ? opts.nf(clock) : deps.nfFake.create({ clock });
  const conn = new RecordingConnection({ clock });
  const givenState = isPlainObject(fx.given) ? Object.assign({}, fx.given) : {};
  // edge: given.points are exported points (PointView subsets). host: `points` stays store state
  // (the router's registry of ingested points, keyed by uuid).
  const givenPoints = role === 'edge' && Array.isArray(givenState.points) ? givenState.points : null;
  if (givenPoints) delete givenState.points;
  const store = new JsonStore({ file: null, clock, initial: givenState });
  const config = {
    id: fx.integration || 'fixture',
    name: fx.name || 'fixture',
    role,
    connection: 'fixture',
    params: fx.params || {},
    mapping: fx.mapping,
    writePolicy: fx.writePolicy,
    validate: 'warn',
    overrides: fx.overrides,
  };
  const integ = new Integration({ config, protocol: compiled, connection: conn, nf, clock, deps, store, log: opts.log || nullLog });
  const errors = [];
  const diff = [];
  /** @type {any} */
  let produced;
  await integ.start();
  try {
    /** @type {any[]} */
    const sent = [];
    integ.bus.on('$published', (r) => sent.push(r));
    /** @type {any} */
    const actual = {};
    // 0. edge: seed the exported points (given.points, or context.points with an inbound message),
    //    so inbound writes can resolve their targets. They also exist in the NF fake.
    const seed = givenPoints || (fx.inbound && fx.context && Array.isArray(fx.context.points) ? fx.context.points : null);
    if (seed && integ.exporter) {
      const pts = seed.map((p, i) => Object.assign({ uuid: `00000000-0000-4000-8000-${String(900 + i).padStart(12, '0')}`, name: p.externalName || p.name || `p${i}`, writable: true }, p));
      if (typeof nf.addPoint === 'function') {
        for (const p of pts) if (!(nf.getPoint && nf.getPoint(p.uuid))) nf.addPoint({ uuid: p.uuid, name: p.name, layer: p.layer || 'model', attrs: p.attrs || {}, value: p.value, writable: p.writable });
      }
      await integ.exporter.setPoints(pts);
    }
    // 1. host writes start first (they may wait for an echo / ack carried by `inbound`)
    let driverDone = null;
    let driverResult;
    if (Array.isArray(fx.driverWrites)) {
      driverDone = integ.handleDriverWrites(fx.driverWrites.map((w, i) => ({
        uuid: (w.point && w.point.uuid) || w.uuid || `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        value: w.value,
        priority: w.priority,
        point: w.point || {},
      }))).then((errs) => { driverResult = errs; return errs; });
      await settle();
    }
    // 2. then the inbound message (e.g. the device's echo or ack)
    if (fx.inbound) {
      const inb = fx.inbound;
      const buf = integ.encodeInbound(inb.topic, inb, fx.route);
      const r = await integ.router.handle(inb.topic, buf, inb.properties ? { properties: inb.properties } : {}, { route: fx.route });
      await settle();
      actual.points = r.points.map(({ t, topic, ...p }) => p);
      actual.writes = r.writes.map((w) => ({ uuid: w.uuid, target: w.target, device: w.device, value: w.value, relinquish: w.relinquish, priority: w.priority }));
      actual.events = r.events;
      actual.stale = r.stale;
      actual.errors = r.errors;
      actual.matched = r.matched;
      if (!r.matched.length && !(fx.expect && Array.isArray(fx.expect.matched))) {
        // Tell "no pattern fits the topic" apart from "a route matched but `when` or
        // knownDevicesOnly turned the message away".
        const fits = integ.compiled.inbound.some((rt) => rt.pattern && rt.pattern.match(inb.topic));
        const why = (r.errors || []).map((e) => e.message).filter(Boolean);
        errors.push(fits
          ? `no inbound route accepted ${inb.topic}: a topic pattern matched, but \`when\` or knownDevicesOnly rejected the message${why.length ? ` (${why.join('; ')})` : ''}`
          : `no inbound route matches ${inb.topic}; ${integ.inboundPatterns()}`);
      }
    }
    // 3. let time pass: an explicit `advance`, then settle pending host writes (confirm timeouts)
    if (fx.advance !== undefined) {
      clock.advance(parseDuration(fx.advance) || 0);
      await settle();
    }
    if (driverDone) {
      for (let i = 0; i < 120 && driverResult === undefined; i++) {
        await settle();
        if (driverResult !== undefined) break;
        if (typeof clock.advance === 'function') clock.advance(1000);
      }
      // Write failures (e.g. a confirm timeout: no echo/ack) are reported as `writeErrors`,
      // separately from route errors; assert them with expect.writeErrors.
      if (driverResult === undefined) errors.push('driver writes did not settle');
      else actual.writeErrors = driverResult;
    }
    if (fx.context || (fx.route && !fx.inbound && !fx.driverWrites)) {
      const ctx = fx.context || {};
      const routeName = fx.route || (integ.compiled.outbound[0] && integ.compiled.outbound[0].name);
      const route = integ.exporter.route(routeName);
      const points = (ctx.points || []).map((p, i) => normalizeView(Object.assign({ uuid: `fixture-point-${i}`, name: p.externalName || `p${i}` }, p)));
      const group = Object.assign({ key: (ctx.group && (ctx.group.key ?? ctx.group.device)) ?? '', asset: {} }, ctx.group || {});
      const msgs = await integ.exporter.render(route, { group, points, trigger: ctx.trigger || 'interval', event: ctx.event, partial: ctx.partial, now: ctx.now ?? now });
      actual.messages = msgs.map((m) => ({ topic: m.topic, payload: m.payload, qos: m.qos, retain: m.retain, valid: m.valid, issues: m.issues, bytes: m.bytes }));
      const first = actual.messages[0] || {};
      actual.topic = first.topic;
      actual.payload = first.payload;
      actual.valid = actual.messages.length > 0 && actual.messages.every((m) => m.valid);
      actual.issues = actual.messages.flatMap((m) => m.issues || []);
      actual.count = actual.messages.length;
    }
    actual.publishes = sent.map((r) => ({ topic: r.topic, payload: r.payload, qos: r.qos, retain: r.retain, route: r.route }));

    const expect = fx.expect || {};
    const exact = !!expect.exact;
    for (const [k, v] of Object.entries(expect)) {
      if (k === 'exact') continue;
      if (k === 'errors') {
        compareErrors(v, actual.errors || [], diff);
        continue;
      }
      if (k === 'valid') {
        if (!!v !== !!actual.valid) diff.push(`valid: expected ${!!v}, got ${!!actual.valid}${actual.issues && actual.issues.length ? ` (${actual.issues.map((x) => x.message).join('; ')})` : ''}`);
        continue;
      }
      if (k === 'issues' && Array.isArray(v) && !v.length) {
        if ((actual.issues || []).length) diff.push(`issues: expected none, got ${actual.issues.map((x) => x.message).join('; ')}`);
        continue;
      }
      subsetMatch(v, actual[k], k, diff, exact);
    }
    if (expect.errors === undefined && actual.errors && actual.errors.length) {
      for (const e of actual.errors) errors.push(`unexpected error${e.route ? ` in ${e.route}` : ''}: ${e.message}`);
    }
    if (opts.withActual) produced = compactActual(actual);
  } finally {
    await integ.stop().catch(() => {});
  }
  return Object.assign({ ok: !diff.length && !errors.length, diff, errors }, produced ? { actual: produced } : {});
}

/**
 * What a fixture produced, without the shortcuts that repeat messages[0] (topic, payload, valid,
 * issues, count) and without empty lists.
 * @param {any} actual
 */
function compactActual(actual) {
  const out = {};
  for (const [k, v] of Object.entries(actual)) {
    if (v === undefined || ['topic', 'payload', 'valid', 'issues', 'count'].includes(k)) continue;
    if (Array.isArray(v) && !v.length && k !== 'messages') continue;
    out[k] = Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? dropUndefined(x) : x)) : v;
  }
  // plain JSON for the admin hook: BigInt (Sparkplug 64-bit values) as strings, Buffers as base64
  return JSON.parse(JSON.stringify(out, (k, v) => {
    if (typeof v === 'bigint') return v.toString();
    if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { base64: Buffer.from(v.data).toString('base64') };
    return v;
  }));
}

/** @param {any} o */
function dropUndefined(o) {
  const r = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && !(Array.isArray(v) && !v.length && k === 'issues')) r[k] = v;
  return r;
}

/** @param {any} expected @param {any[]} actual @param {string[]} diff */
function compareErrors(expected, actual, diff) {
  const list = Array.isArray(expected) ? expected : [expected];
  if (!list.length) {
    if (actual.length) diff.push(`errors: expected none, got ${actual.map((e) => e.message).join('; ')}`);
    return;
  }
  for (const e of list) {
    const want = typeof e === 'string' ? e : e && e.message;
    if (!actual.some((a) => String(a.message).includes(String(want)))) diff.push(`errors: no error containing "${want}" (got ${actual.map((a) => a.message).join('; ') || 'none'})`);
  }
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

/**
 * Subset match per §11.
 * @param {any} expected @param {any} actual @param {string} path @param {string[]} diff @param {boolean} exact
 * @returns {boolean}
 */
function subsetMatch(expected, actual, path, diff, exact) {
  const before = diff.length;
  match(expected, actual, path);
  return diff.length === before;

  function match(e, a, p) {
    if (typeof e === 'number' && typeof a === 'number') {
      if (!(Math.abs(e - a) <= 1e-9 || (Number.isNaN(e) && Number.isNaN(a)))) diff.push(`${p}: expected ${e}, got ${a}`);
      return;
    }
    if (Array.isArray(e)) {
      if (!Array.isArray(a)) {
        diff.push(`${p}: expected an array, got ${describe(a)}`);
        return;
      }
      if (!e.length) {
        if (a.length) diff.push(`${p}: expected none, got ${a.length}`);
        return;
      }
      if (exact) {
        if (e.length !== a.length) diff.push(`${p}: expected ${e.length} items, got ${a.length}`);
        e.forEach((x, i) => match(x, a[i], `${p}[${i}]`));
        return;
      }
      const used = new Set();
      e.forEach((x, i) => {
        const idx = a.findIndex((y, j) => !used.has(j) && quiet(x, y));
        if (idx < 0) {
          // Report against the same index for a useful message.
          if (a[i] !== undefined && !used.has(i)) match(x, a[i], `${p}[${i}]`);
          else diff.push(`${p}[${i}]: no matching item for ${JSON.stringify(x)}`);
        } else used.add(idx);
      });
      return;
    }
    if (isPlainObject(e)) {
      if (!isPlainObject(a)) {
        diff.push(`${p}: expected an object, got ${describe(a)}`);
        return;
      }
      for (const [k, v] of Object.entries(e)) {
        if (v === undefined) continue;
        if (!(k in a) && v !== null) {
          diff.push(`${p}.${k}: missing (expected ${JSON.stringify(v)})`);
          continue;
        }
        match(v, a[k], `${p}.${k}`);
      }
      if (exact) for (const k of Object.keys(a)) if (!(k in e) && a[k] !== undefined) diff.push(`${p}.${k}: unexpected key`);
      return;
    }
    if (e === null && (a === null || a === undefined)) return;
    if (e !== a) diff.push(`${p}: expected ${JSON.stringify(e)}, got ${describe(a)}`);
  }

  function quiet(e, a) {
    const d = [];
    subsetMatch(e, a, '', d, exact);
    return d.length === 0;
  }
}

/** @param {any} v */
function describe(v) {
  if (v === undefined) return 'undefined';
  try {
    const s = JSON.stringify(v);
    return s.length > 200 ? s.slice(0, 200) + '…' : s;
  } catch {
    return String(v);
  }
}

module.exports = { runFixtures, subsetMatch, fixtureClock };
