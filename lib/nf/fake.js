'use strict';
/**
 * In-memory NF adapter with the same interface as lib/nf/index.js, for tests
 * and fixtures.
 *
 * The command-service model follows gobac src/command and the comments in
 * hpl/v2/command.proto:
 *  - per-point emulated priority array: one value per priority slot, last
 *    write wins, lowest number = highest priority; only the top slot reaches
 *    the "device" (a WRITE action is recorded and the point value changes);
 *  - `cancelOnConflict` (request-level or per write): a write into a slot that
 *    already holds a value fails with "Exclusivity violation" -- including a
 *    value written earlier by the SAME command, as in the real service;
 *  - device errors inside a command do not fail Write: the write is kept as
 *    a pending write in BACKOFF (visible via get().pendingWrites), the point
 *    gets an error, and retryPending() retries it; setWriteDelay() keeps a
 *    point's writes pending in SCHEDULED (accepted, not delivered yet);
 *  - `cancelOnError`: any error in the reply ends the command;
 *  - names are unique among running commands (start adopts, like the real
 *    adapter); expirations are capped at 24h; writes into a missing/expired
 *    command throw "writes require an active command";
 *  - Clear relinquishes slots without ending the command; ending (cancel or
 *    expiry) relinquishes every slot the command holds. When no slot is left
 *    the point reverts to its pre-write value.
 */

const V = require('./values');
const { defaultClock } = require('./stream');

const MAX_COMMAND_MS = 24 * 3600 * 1000;

function create({ clock = defaultClock, echoWrites = true, echoDelayMs = 0 } = {}) {
  /** @type {Map<string, any>} */
  const points = new Map();
  const history = new Map(); // uuid -> [{ts, value}]
  const errorsHist = new Map(); // uuid -> [{ts, message}]
  const commands = new Map(); // id -> cmd
  const names = new Map(); // name -> id (running only)
  const pa = new Map(); // uuid -> Map<priority, {commandId, value}>
  const writebackValue = new Map(); // uuid -> value before the first command write
  const writeErrors = new Map(); // uuid -> message (simulated device failure)
  const writeDelays = new Set(); // uuids whose writes stay scheduled (not delivered yet)
  const dataObservers = new Set();
  const actionObservers = new Set();
  const actions = [];
  const filesStore = new Map();
  const injected = new Map(); // method -> [Error]
  let nextId = 1;
  let version = 0;

  const calls = { all: [] };
  const record = (method, args) => {
    (calls[method] || (calls[method] = [])).push(args);
    calls.all.push({ method, args });
    const inj = injected.get(method);
    if (inj && inj.length) throw inj.shift();
  };

  // ------------------------------------------------------------- points
  function addPoint(p) {
    const layers = { ...(p.layers || {}) };
    const layer = p.layer || 'hpl:fake:1';
    layers[layer] = { ...(layers[layer] || {}), ...(p.attrs || {}) };
    const rec = {
      uuid: p.uuid, name: p.name || p.uuid, layer, layers,
      parentName: p.parentName || '', units: p.units || null, enum: p.enum,
      writable: p.writable, hplDriver: p.hplDriver || '',
      latest: null, latestError: null,
    };
    points.set(p.uuid, rec);
    if (p.value !== undefined) setValue(p.uuid, p.value, p.ts ?? clock.now(), { notify: false });
    return rec;
  }

  function toNfJson(rec) {
    const split = Object.entries(rec.layers).map(([layer, attrs]) => ({ layer, attrs: { ...attrs } }));
    if (rec.writable !== undefined) {
      const own = split.find((s) => s.layer === rec.layer);
      if (own && own.attrs.writable === undefined) own.attrs.writable = rec.writable ? 'true' : 'false';
    }
    return {
      uuid: rec.uuid, name: rec.name, layer: rec.layer, splitAttrs: split,
      units: rec.units || 'UNITS_UNKNOWN', enum: rec.enum ? { values: rec.enum } : undefined,
      parentName: rec.parentName, hplDriver: rec.hplDriver,
      latestValue: rec.latest ? V.toHplValue(rec.latest.value, rec.latest.ts) : undefined,
      latestError: rec.latestError ? { ts: V.msToIso(rec.latestError.ts), message: rec.latestError.message } : undefined,
    };
  }
  const view = (rec) => V.pointView(toNfJson(rec), { primaryLayer: rec.layer });

  function setValue(uuid, value, ts, { notify = true, layer } = {}) {
    const rec = points.get(uuid);
    if (!rec) return;
    rec.latest = { value, ts };
    if (!history.has(uuid)) history.set(uuid, []);
    history.get(uuid).push({ ts, value });
    version++;
    if (notify) {
      const u = { uuid, value, ts, layer: layer || rec.layer, version: String(version) };
      for (const o of [...dataObservers]) {
        if (o.match(uuid, rec)) {
          try { o.cb(u); } catch (_) { /* observer errors are the observer's problem */ }
        }
      }
    }
  }

  function attrLookup(rec, prop, layerHint) {
    if (prop === 'name') return rec.name;
    if (prop === 'uuid') return rec.uuid;
    if (prop === 'layer') return rec.layer;
    if (layerHint && rec.layers[layerHint]) return rec.layers[layerHint][prop];
    for (const l of [rec.layer, ...Object.keys(rec.layers)]) {
      const a = rec.layers[l];
      if (a && a[prop] !== undefined) return a[prop];
    }
    return undefined;
  }

  /** Structured query (subset of hpl Query) evaluation. */
  function matchQuery(rec, q, layer) {
    if (!q || (typeof q === 'object' && !Object.keys(q).length)) return true;
    if (typeof q === 'function') return !!q(view(rec));
    if (q.and) return q.and.every((x) => matchQuery(rec, x, layer));
    if (q.or) return q.or.some((x) => matchQuery(rec, x, layer));
    if (q.not) return !matchQuery(rec, q.not, layer);
    if (q.field) {
      const f = q.field;
      const v = attrLookup(rec, f.property, f.layer || (layer && layer !== 'default' ? layer : undefined));
      if (f.exists) return v !== undefined && v !== '';
      if (f.numeric) {
        const n = Number(v);
        if (!Number.isFinite(n)) return false;
        const lo = f.numeric.minInfinity ? -Infinity : Number(f.numeric.minValue ?? -Infinity);
        const hi = f.numeric.maxInfinity ? Infinity : Number(f.numeric.maxValue ?? Infinity);
        return n >= lo && n <= hi;
      }
      if (v === undefined) return false;
      const text = String(f.text ?? '');
      if (f.wildcard || text.includes('*')) {
        const re = new RegExp(`^${text.split('*').map(escapeRe).join('.*')}$`, 'i');
        return re.test(String(v));
      }
      // TAG semantics: comma-separated values match any
      return String(v).split(',').map((s) => s.trim().toLowerCase()).includes(text.toLowerCase()) || String(v) === text;
    }
    return true;
  }

  const pointsApi = {
    async query(q, { layer } = {}) {
      record('query', { query: q, layer });
      return [...points.values()].filter((r) => (!layer || layer === 'default' || r.layers[layer]) && matchQuery(r, q, layer)).map(view);
    },
    async upsert(list) {
      record('upsert', list);
      for (const p of list) {
        let rec = points.get(p.uuid);
        if (!rec) rec = addPoint({ uuid: p.uuid, layer: p.layer, name: p.name });
        const layer = p.layer || rec.layer;
        rec.layers[layer] = { ...(rec.layers[layer] || {}), ...V.stringifyAttrs(p.attrs) };
        if (p.name !== undefined) rec.name = p.name;
        if (p.parentName !== undefined) rec.parentName = p.parentName;
        if (p.units !== undefined) rec.units = p.units;
        if (p.enum !== undefined) rec.enum = p.enum;
        if (p.writable !== undefined) rec.writable = p.writable;
        if (p.hplDriver !== undefined) rec.hplDriver = p.hplDriver;
      }
      return { results: list.map((p) => ({ uuid: p.uuid, success: true })) };
    },
    async writeData(items) {
      record('writeData', items);
      const errors = [];
      for (const it of items) {
        if (!points.has(it.uuid)) { errors.push({ uuid: it.uuid, message: 'point not found' }); continue; }
        const vals = [...(it.values || [])].sort((a, b) => (V.msOf(a.ts) ?? 0) - (V.msOf(b.ts) ?? 0));
        for (const v of vals) setValue(it.uuid, v.value, V.msOf(v.ts) ?? clock.now(), { layer: it.layer });
        for (const e of it.errors || []) addError(it.uuid, e.message, V.msOf(e.ts) ?? clock.now());
      }
      return { written: items.length - errors.length, errors };
    },
    async latest(uuids) {
      record('latest', uuids);
      const out = {};
      for (const u of uuids) {
        const r = points.get(u);
        if (r) { const v = view(r); out[u] = { value: v.value, ts: v.ts, quality: v.quality, status: v.status }; }
      }
      return out;
    },
    async markStale(uuids, ts) {
      record('markStale', { uuids, ts });
      for (const u of uuids) addError(u, 'stale', ts ?? clock.now());
    },
    async getById(uuids) { return uuids.map((u) => points.get(u)).filter(Boolean).map(toNfJson); },
    observe(sel, cb) {
      record('observePoints', sel);
      const uuidSet = sel.uuids ? new Set(sel.uuids) : null;
      const o = {
        cb,
        match: (uuid, rec) => {
          if (uuidSet) return uuidSet.has(uuid);
          if (sel.query) return matchQuery(rec, sel.query, sel.layer);
          if (sel.layer) return rec.layer === sel.layer || !!rec.layers[sel.layer];
          return true;
        },
      };
      dataObservers.add(o);
      return { stop() { dataObservers.delete(o); }, stats() { return { state: 'open' }; } };
    },
  };

  function addError(uuid, message, ts) {
    const rec = points.get(uuid);
    if (!rec) return;
    rec.latestError = { message, ts };
    if (!errorsHist.has(uuid)) errorsHist.set(uuid, []);
    errorsHist.get(uuid).push({ ts, message });
  }

  // ----------------------------------------------------------- commands
  function emitAction(a) {
    version++;
    const act = { ts: clock.now(), version: String(version), ...a };
    actions.push(act);
    for (const o of [...actionObservers]) {
      if (o.match(act)) { try { o.cb(act); } catch (_) { /* ignore */ } }
    }
  }

  function top(uuid) {
    const slots = pa.get(uuid);
    if (!slots || !slots.size) return null;
    const prio = Math.min(...slots.keys());
    return { priority: prio, ...slots.get(prio) };
  }

  /** Apply the effect of a priority-array change: device write or revert. */
  function settle(uuid, before) {
    const after = top(uuid);
    const rec = points.get(uuid);
    if (!rec) return;
    if (after && (!before || before.priority !== after.priority || before.commandId !== after.commandId || !V.valuesEqual(before.value, after.value))) {
      emitAction({ type: 'WRITE', commandId: after.commandId, uuid, layer: rec.layer, value: after.value });
      deviceEcho(uuid, after.value);
    } else if (!after && before) {
      const wb = writebackValue.get(uuid);
      writebackValue.delete(uuid);
      // the real service reverts by writing back the value read before the
      // first command write (CLEAR_WRITEBACK_READ at first write, then this)
      emitAction({ type: 'CLEAR_WRITEBACK_WRITE', commandId: before.commandId, uuid, layer: rec.layer, value: wb === undefined ? null : wb });
      if (wb !== undefined) deviceEcho(uuid, wb);
    }
  }

  function deviceEcho(uuid, value) {
    if (!echoWrites) return;
    const go = () => setValue(uuid, value, clock.now());
    if (echoDelayMs > 0) clock.setTimeout(go, echoDelayMs); else go();
  }

  function expireDue() {
    const now = clock.now();
    for (const c of [...commands.values()]) if (c.active && c.expiresAt !== null && c.expiresAt <= now) endCommand(c, 'expired');
  }

  function armExpiry(c) {
    if (c.timer) clock.clearTimeout(c.timer);
    c.timer = null;
    if (c.expiresAt === null) return;
    c.timer = clock.setTimeout(() => { if (c.active && c.expiresAt <= clock.now()) endCommand(c, 'expired'); else if (c.active) armExpiry(c); }, Math.max(0, c.expiresAt - clock.now()));
  }

  function releaseSlot(c, uuid, prio) {
    const slots = pa.get(uuid);
    if (!slots) return false;
    const s = slots.get(prio);
    if (!s || s.commandId !== c.id) return false;
    const before = top(uuid);
    slots.delete(prio);
    c.slots.delete(`${uuid}|${prio}`);
    settle(uuid, before);
    return true;
  }

  function endCommand(c, reason) {
    if (!c.active) return;
    c.pending.clear();
    for (const key of [...c.slots]) {
      const [uuid, prio] = splitKey(key);
      releaseSlot(c, uuid, prio);
    }
    c.active = false;
    c.endedReason = reason;
    if (c.timer) clock.clearTimeout(c.timer);
    if (names.get(c.name) === c.id) names.delete(c.name);
    emitAction({ type: 'END_COMPLETE', commandId: c.id, value: reason });
  }

  function err(message, status, extra = {}) {
    const e = new Error(message);
    e.status = status;
    e.code = 'E_NF';
    Object.assign(e, extra);
    return e;
  }

  function getActive(id) {
    expireDue();
    const c = commands.get(String(id));
    return c && c.active ? c : null;
  }

  function cmdOut(c) {
    return {
      id: c.id, name: c.name, startedAt: c.startedAt, expiresAt: c.expiresAt,
      activeWrites: [...c.slots].map((k) => { const [uuid, prio] = splitKey(k); return { uuid, priority: prio, value: pa.get(uuid).get(prio).value }; }),
      pendingWrites: [...c.pending.values()].map((p) => ({ ...p })),
    };
  }

  function startRaw({ name = '', durationMs, expiresAt, persistentOk = true } = {}) {
    expireDue();
    const now = clock.now();
    let exp; let persistent = false;
    if (expiresAt !== undefined && expiresAt !== null) {
      exp = V.msOf(expiresAt);
      if (exp <= now) throw err('Command must contain expiration time in the future', 400);
      exp = Math.min(exp, now + MAX_COMMAND_MS);
    } else if (durationMs !== undefined && durationMs !== null) {
      if (durationMs < 0) throw err('Duration value out of range', 400);
      exp = now + Math.min(durationMs, MAX_COMMAND_MS);
    } else {
      if (!persistentOk) throw err('Specify expiration or duration', 400);
      persistent = true;
      exp = now + MAX_COMMAND_MS;
    }
    if (name && names.has(name)) {
      const existing = commands.get(names.get(name));
      return { id: existing.id, expiresAt: existing.expiresAt, adopted: true, persistent };
    }
    const id = String(nextId++);
    const c = { id, name, startedAt: now, expiresAt: exp, active: true, slots: new Set(), pending: new Map(), timer: null };
    commands.set(id, c);
    if (name) names.set(name, id);
    armExpiry(c);
    return { id, expiresAt: exp, adopted: false, persistent };
  }

  function writeRaw({ commandId, writes, cancelOnConflict = false, cancelOnError = false, systemPriority }) {
    const c = getActive(commandId);
    if (!c) throw err('Write: writes require an active command', 400, { inactiveCommand: true });
    const errors = [];
    for (const w of writes) {
      const uuid = w.uuid;
      const prio = Number(w.priority || systemPriority || 16);
      const rec = points.get(uuid);
      if (!rec) { errors.push({ uuid, message: 'point not found' }); continue; }
      if (!pa.has(uuid)) pa.set(uuid, new Map());
      const slots = pa.get(uuid);
      const holder = slots.get(prio);
      // Like gobac command/main.go checkOverideAtPriority: ANY value already
      // in the slot (even this command's own) is a conflict.
      if ((cancelOnConflict || w.cancelOnConflict) && holder) {
        errors.push({ uuid, message: 'Exclusivity violation' });
        continue;
      }
      const before = top(uuid);
      if (w.value === null || w.value === undefined) {
        // a null write relinquishes the slot (what Clear does)
        if (holder && holder.commandId === c.id) releaseSlot(c, uuid, prio);
        continue;
      }
      if (writeErrors.has(uuid) && (!before || prio <= before.priority)) {
        // Inside a command a device error does not fail the Write call: the
        // write stays pending in backoff and is retried (spike, NF 3.10.9).
        const message = writeErrors.get(uuid);
        c.pending.set(`${uuid}|${prio}`, { id: `pw-${nextId++}`, uuid, priority: prio, value: w.value, attempts: 1, status: 'BACKOFF', error: message, lastAttempt: clock.now() });
        addError(uuid, message, clock.now());
        emitAction({ type: 'WRITE', commandId: c.id, uuid, layer: rec.layer, error: message, attempt: 1 });
        continue;
      }
      if (writeDelays.has(uuid) && (!before || prio <= before.priority)) {
        // accepted by the service, not delivered yet (the worker has not reached it)
        c.pending.set(`${uuid}|${prio}`, { id: `pw-${nextId++}`, uuid, priority: prio, value: w.value, attempts: 0, status: 'SCHEDULED', lastAttempt: null });
        continue;
      }
      c.pending.delete(`${uuid}|${prio}`);
      if (!before && !writebackValue.has(uuid)) {
        writebackValue.set(uuid, rec.latest ? rec.latest.value : null);
        emitAction({ type: 'CLEAR_WRITEBACK_READ', commandId: c.id, uuid, layer: rec.layer, value: writebackValue.get(uuid) });
      }
      if (holder && holder.commandId !== c.id) {
        const other = commands.get(holder.commandId);
        if (other) other.slots.delete(`${uuid}|${prio}`);
      }
      slots.set(prio, { commandId: c.id, value: w.value });
      c.slots.add(`${uuid}|${prio}`);
      settle(uuid, before);
    }
    if (cancelOnError && errors.length) endCommand(c, 'error');
    return { errors };
  }

  const commandsApi = {
    async start(args = {}) {
      record('start', args);
      return startRaw(args);
    },
    async write(args) {
      record('write', args);
      return writeRaw(args);
    },
    async extend(id, expiresAt) {
      record('extend', { id, expiresAt });
      const c = getActive(id);
      if (!c) throw err('ExtendCommand: A matching command could not be found', 404, { inactiveCommand: true });
      const exp = V.msOf(expiresAt);
      if (exp <= clock.now()) throw err('ExtendCommand: Command must contain expiration time in the future', 400);
      c.expiresAt = Math.min(exp, clock.now() + MAX_COMMAND_MS);
      armExpiry(c);
      emitAction({ type: 'EXTEND', commandId: c.id, value: c.expiresAt });
      return { expiresAt: c.expiresAt };
    },
    async clear(id, clears) {
      record('clear', { id, clears });
      const c = getActive(id);
      if (!c) throw err('Clear: writes require an active command', 400, { inactiveCommand: true });
      const errors = [];
      for (const cl of clears) {
        const prios = cl.priority ? [Number(cl.priority)] : [...c.slots].map(splitKey).filter(([u]) => u === cl.uuid).map(([, p]) => p);
        let any = false;
        for (const [k, pw] of [...c.pending]) if (pw.uuid === cl.uuid && (!cl.priority || pw.priority === Number(cl.priority))) { c.pending.delete(k); any = true; }
        for (const p of prios) any = releaseSlot(c, cl.uuid, p) || any;
        if (!any) errors.push({ uuid: cl.uuid, message: 'point was not written by this command' });
      }
      return { errors };
    },
    async cancel(id) {
      record('cancel', { id });
      const c = getActive(id);
      if (!c) return { notFound: true };
      endCommand(c, 'cancelled');
      return {};
    },
    async list() {
      record('list', {});
      expireDue();
      return [...commands.values()].filter((c) => c.active).map(cmdOut);
    },
    async get({ id, name } = {}) {
      record('get', { id, name });
      expireDue();
      let c = null;
      if (id !== undefined && id !== null) c = commands.get(String(id));
      else if (name && names.has(name)) c = commands.get(names.get(name));
      return c && c.active ? cmdOut(c) : null;
    },
    observe(sel, cb) {
      record('observeCommands', sel);
      const uuids = sel.uuids ? new Set(sel.uuids) : null;
      const ids = sel.commandIds ? new Set(sel.commandIds.map(String)) : null;
      const o = {
        cb,
        match: (a) => (!sel.uuid || a.uuid === sel.uuid) && (!uuids || uuids.has(a.uuid))
          && (!sel.layer || a.layer === sel.layer) && (!ids || ids.has(a.commandId)),
      };
      actionObservers.add(o);
      return { stop() { actionObservers.delete(o); }, stats() { return { state: 'open' }; } };
    },
  };

  // -------------------------------------------------------------- files
  const norm = (p) => String(p).replace(/^\/+/, '');
  const filesApi = {
    async read(p) { record('fileRead', p); const v = filesStore.get(norm(p)); return v === undefined ? null : v; },
    async write(p, content) {
      record('fileWrite', { path: p });
      filesStore.set(norm(p), typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2));
    },
    async list(dir) {
      const d = norm(dir).replace(/\/?$/, '/');
      const out = new Set();
      for (const k of filesStore.keys()) if (k.startsWith(d)) out.add(k.slice(d.length).split('/')[0]);
      return [...out].sort();
    },
    async remove(p) { filesStore.delete(norm(p)); },
  };

  // ------------------------------------------------------------ helpers
  const fake = {
    points: pointsApi,
    commands: commandsApi,
    files: filesApi,
    calls,
    actions,
    MAX_COMMAND_MS,
    addPoint,
    addPoints(list) { return list.map(addPoint); },
    getPoint(uuid) { const r = points.get(uuid); return r ? view(r) : null; },
    pointRecord(uuid) { return points.get(uuid); },
    history(uuid) { return [...(history.get(uuid) || [])]; },
    errors(uuid) { return [...(errorsHist.get(uuid) || [])]; },
    /** Simulate a value update from the field (ObserveDataUpdates). */
    emitUpdate(uuid, value, ts) {
      if (!points.has(uuid)) addPoint({ uuid });
      setValue(uuid, value, ts ?? clock.now());
    },
    /** Simulate a point error (e.g. comm failure). */
    emitError(uuid, message, ts) { addError(uuid, message, ts ?? clock.now()); },
    /**
     * Simulate a local BMS/operator write: another command writes the point.
     * @returns {{commandId: string}}
     */
    externalWrite(uuid, value, { priority = 8, name, durationMs = 3600000 } = {}) {
      const c = startRaw({ name: name || `external:${nextId}`, durationMs });
      writeRaw({ commandId: c.id, writes: [{ uuid, value, priority }] });
      return { commandId: c.id };
    },
    /** End an external command (operator releases). */
    externalRelease(commandId) { const c = commands.get(String(commandId)); if (c) endCommand(c, 'cancelled'); },
    /** Simulate a device that rejects writes to a point (null clears). */
    setWriteError(uuid, message) {
      if (message) writeErrors.set(uuid, message);
      else { writeErrors.delete(uuid); fake.retryPending(); }
    },
    /** Keep a point's writes pending (SCHEDULED, no error) until called again with false. */
    setWriteDelay(uuid, on = true) {
      if (on) writeDelays.add(uuid);
      else { writeDelays.delete(uuid); fake.retryPending(); }
    },
    /** Retry every pending write, as the command worker would. */
    retryPending() {
      for (const c of commands.values()) {
        if (!c.active) continue;
        for (const [k, p] of [...c.pending]) {
          if (writeErrors.has(p.uuid)) {
            p.attempts++; p.lastAttempt = clock.now(); p.status = 'BACKOFF'; p.error = writeErrors.get(p.uuid);
            addError(p.uuid, p.error, clock.now());
            continue;
          }
          if (writeDelays.has(p.uuid)) continue;
          c.pending.delete(k);
          writeRaw({ commandId: c.id, writes: [{ uuid: p.uuid, value: p.value, priority: p.priority }] });
        }
      }
    },
    /** Make the next call to `method` throw `error`. */
    failNext(method, error) { if (!injected.has(method)) injected.set(method, []); injected.get(method).push(error); },
    /** Current top of the emulated priority array. */
    effective(uuid) { return top(uuid); },
    priorityArray(uuid) { const s = pa.get(uuid); return s ? Object.fromEntries([...s.entries()].sort((a, b) => a[0] - b[0])) : {}; },
    command(id) { const c = commands.get(String(id)); return c ? { ...cmdOut(c), active: c.active, endedReason: c.endedReason } : null; },
    activeCommands() { expireDue(); return [...commands.values()].filter((c) => c.active).map(cmdOut); },
    /** Run expiry now (timers also do this when the clock advances). */
    expire() { expireDue(); },
    files_: filesStore,
    reset() {
      for (const k of Object.keys(calls)) calls[k] = [];
      actions.length = 0;
    },
  };
  return fake;
}

function splitKey(k) { const i = k.lastIndexOf('|'); return [k.slice(0, i), Number(k.slice(i + 1))]; }
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

module.exports = { create };
