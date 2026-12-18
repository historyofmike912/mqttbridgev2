'use strict';
/**
 * The real NF adapter (internals §6). The only module that talks to NF.
 *
 * `http` is the applications-sdk axios instance (`sdk.http`): base URL
 * http://127.0.0.1:8080 (envoy), bearer token attached by an interceptor,
 * 5 s default timeout. Note that its error interceptor rejects with a plain
 * object `{message, status, code, ...}` (no `response`), so errors are
 * classified from both shapes here.
 */

const fs = require('fs');
const path = require('path');
const EP = require('./endpoints');
const V = require('./values');
const { openStream, serializeParams, defaultClock, nullLog } = require('./stream');

const MAX_COMMAND_MS = 24 * 3600 * 1000; // command service rejects expirations > 24h out

/**
 * @param {object} deps
 * @param {object} deps.http axios-like instance
 * @param {object} [deps.log]
 * @param {object} [deps.clock]
 * @param {object} [deps.options]
 * @param {number} [deps.options.writeConcurrency=8] parallel requests for per-point fallbacks
 * @param {number} [deps.options.writeBatchSize=500] points per AddData request
 * @param {number} [deps.options.writeFlushMs=0] coalescing window for writeData
 * @param {number} [deps.options.pageSize=500] query page size
 * @param {number} [deps.options.idChunk=100] uuids per GetPointsById request
 * @param {number} [deps.options.observeUuidLimit=150] above this, observe the whole stream and filter locally
 * @param {string} [deps.options.filesRoot] root for nf.files (default process.cwd(), i.e. /app)
 * @param {string} [deps.options.filesMode='fs'] 'fs' | 'rest'
 * @param {string} [deps.options.appId] required for filesMode 'rest'
 * @param {string} [deps.options.staleMessage='stale']
 */
function create({ http, log = nullLog, clock = defaultClock, options = {} } = {}) {
  if (!http) throw new Error('nf adapter: http (sdk.http) is required');
  const opt = {
    writeConcurrency: 8, writeBatchSize: 500, writeFlushMs: 0, pageSize: 500, idChunk: 100,
    observeUuidLimit: 150, filesMode: 'fs', staleMessage: 'stale', ...options,
  };
  const state = { batchDataSupported: true, clearSupported: true, getByNameSupported: true };

  // ---------------------------------------------------------------- points
  async function query(q, { layer = 'default', limit, full = true } = {}) {
    const out = [];
    let offset = 0;
    for (;;) {
      const body = { layer, pageOffset: offset, pageSize: opt.pageSize, responseFormat: 'LAYERS_SPLIT' };
      if (q && Object.keys(q).length) body.structuredQuery = q;
      const res = await http.post(EP.POINT_QUERY, body);
      const pts = (res.data && res.data.points) || [];
      out.push(...pts);
      const total = Number((res.data && res.data.totalCount) || 0);
      offset += pts.length;
      if (!pts.length || offset >= total || (limit && out.length >= limit)) break;
    }
    let points = limit ? out.slice(0, limit) : out;
    // A base-layer query only returns that layer's attributes. Re-read by id
    // with layer '' so every layer's attributes are present (the point
    // service loads all of a point's layers when layer is empty).
    const single = points.every((p) => (p.splitAttrs || []).length <= 1);
    if (full && points.length && single && layer !== 'default') {
      const byId = await getById(points.map((p) => p.uuid), '');
      const m = new Map(byId.map((p) => [p.uuid, p]));
      points = points.map((p) => m.get(p.uuid) || p);
    }
    return points.map((p) => V.pointView(p));
  }

  async function getById(uuids, layer = '') {
    const out = [];
    for (let i = 0; i < uuids.length; i += opt.idChunk) {
      const chunk = uuids.slice(i, i + opt.idChunk);
      const res = await http.get(EP.POINTS_BY_ID, {
        params: { layer, uuids: chunk, responseFormat: 'LAYERS_SPLIT' },
        paramsSerializer: serializeParams,
      });
      out.push(...((res.data && res.data.points) || []));
    }
    return out;
  }

  async function upsert(points, { async: isAsync = false } = {}) {
    if (!points || !points.length) return { results: [] };
    const body = {
      isAsync,
      points: points.map((p) => {
        const attrs = V.stringifyAttrs(p.attrs);
        if (p.writable !== undefined && p.writable !== null) attrs.writable = p.writable ? 'true' : 'false';
        const o = { uuid: p.uuid, layer: p.layer, attrs };
        if (p.name !== undefined) o.name = p.name;
        if (p.parentName !== undefined) o.parentName = p.parentName;
        if (p.units) o.units = p.units;
        if (p.displayUnits !== undefined) o.displayUnits = p.displayUnits;
        if (Array.isArray(p.enum) && p.enum.length) o.enum = { values: p.enum.map(String) };
        if (p.hplDriver) o.hplDriver = p.hplDriver;
        if (p.protocolId) o.protocolId = p.protocolId;
        if (p.description) o.description = p.description;
        o.pointType = p.pointType || 'POINT';
        return o;
      }),
    };
    const res = await http.post(EP.POINTS_UPDATE, body);
    return res.data || {};
  }

  // writeData: coalesced, batched through AddData, falling back to one
  // AddPointsData request per point with bounded concurrency.
  let pending = []; // [{item, resolve, reject}]
  let flushTimer = null;
  function writeData(items) {
    if (!items || !items.length) return Promise.resolve({ written: 0, errors: [] });
    return new Promise((resolve, reject) => {
      pending.push({ items, resolve, reject });
      if (!flushTimer) flushTimer = clock.setTimeout(flush, opt.writeFlushMs);
    });
  }

  async function flush() {
    flushTimer = null;
    const batch = pending;
    pending = [];
    // merge values per (layer, uuid), preserving order
    const byKey = new Map();
    for (const b of batch) {
      for (const it of b.items) {
        const k = `${it.layer || ''}\u0000${it.uuid}`;
        let e = byKey.get(k);
        if (!e) { e = { uuid: it.uuid, layer: it.layer || '', values: [], errors: [] }; byKey.set(k, e); }
        for (const v of it.values || []) e.values.push(V.toHplValue(v.value, V.msOf(v.ts) ?? clock.now(), v.type));
        for (const er of it.errors || []) e.errors.push({ ts: V.msToIso(V.msOf(er.ts) ?? clock.now()), message: String(er.message) });
      }
    }
    const entries = [...byKey.values()].filter((e) => e.values.length || e.errors.length);
    const errors = [];
    try {
      const byLayer = new Map();
      for (const e of entries) {
        if (!byLayer.has(e.layer)) byLayer.set(e.layer, []);
        byLayer.get(e.layer).push(e);
      }
      for (const [layer, list] of byLayer) {
        for (let i = 0; i < list.length; i += opt.writeBatchSize) {
          const chunk = list.slice(i, i + opt.writeBatchSize);
          errors.push(...(await sendData(layer, chunk)));
        }
      }
      const result = { written: entries.length, errors };
      for (const b of batch) b.resolve(result);
    } catch (err) {
      for (const b of batch) b.reject(err);
    }
  }

  async function sendData(layer, chunk) {
    if (state.batchDataSupported) {
      try {
        await http.post(EP.POINTS_DATA_BATCH, {
          layer,
          isAsync: false,
          points: chunk.map((e) => ({ uuid: e.uuid, values: e.values, errors: e.errors })),
        });
        return [];
      } catch (err) {
        const s = statusOf(err);
        if (s === 404 || s === 405 || s === 501 || isUnimplemented(err)) {
          state.batchDataSupported = false;
          log.info('nf: batched AddData unavailable, falling back to per-point AddPointsData', { status: s });
        } else {
          throw err;
        }
      }
    }
    const errors = [];
    await mapLimit(chunk, opt.writeConcurrency, async (e) => {
      try {
        await http.post(EP.POINT_DATA, { uuid: e.uuid, layer, values: e.values, errors: e.errors });
      } catch (err) {
        errors.push({ uuid: e.uuid, message: errText(err) });
      }
    });
    return errors;
  }

  async function latest(uuids) {
    const pts = await getById(uuids, '');
    const out = {};
    for (const p of pts) out[p.uuid] = V.latestOf(p);
    return out;
  }

  async function markStale(uuids, ts) {
    const t = ts ?? clock.now();
    // Group by layer is not known here; data errors are layer-agnostic in AddPointsData.
    return writeData(uuids.map((uuid) => ({ uuid, layer: '', errors: [{ ts: t, message: opt.staleMessage }] })));
  }

  /**
   * ObserveDataUpdates. Server filters (verified on NF 3.10.9): `uuids=`
   * (repeated) and `structuredQuery` as dotted query params; `layer=` does
   * NOT filter, so a layer selection is filtered locally on the reply's
   * `layer`. A query that cannot be expressed as dotted params (and/or/not
   * lists) is resolved to uuids first; large uuid sets use the unfiltered
   * stream plus a local filter. Resumes with `version=<last seen>`
   * (exclusive; the WAL replays without gaps).
   */
  function observePoints(sel, onUpdate) {
    let stopped = false;
    let handle = null;
    let lastVersion = sel.version || '';
    let filter = null;
    const start = async () => {
      const params = { wait: true };
      let uuids = sel.uuids;
      const dotted = sel.query && !uuids ? flattenQuery(sel.query, 'structuredQuery') : null;
      if (dotted) Object.assign(params, dotted);
      else if (!uuids && sel.query) uuids = (await query(sel.query, { layer: sel.layer || 'default', full: false })).map((p) => p.uuid);
      if (uuids) {
        if (uuids.length <= opt.observeUuidLimit) params.uuids = uuids;
        filter = new Set(uuids);
      }
      const layerFilter = !uuids && !dotted && sel.layer ? sel.layer : null;
      if (stopped) return;
      handle = openStream({
        http, log, clock, path: EP.DATA_UPDATES,
        params: () => ({ ...params, version: lastVersion || undefined }),
        idleTimeoutMs: sel.idleTimeoutMs || 0,
        onMessage: (r) => {
          if (r.version) lastVersion = r.version;
          if (!r.uuid || (filter && !filter.has(r.uuid))) return;
          if (layerFilter && r.layer && r.layer !== layerFilter) return;
          if (r.type && r.type !== 'VALUE') return; // ADDED / DELETED / METADATA
          const v = V.fromHplValue(r.value);
          if (!v.has) return;
          onUpdate({ uuid: r.uuid, value: v.value, ts: v.ts ?? clock.now(), layer: r.layer, version: r.version });
        },
        onError: (e) => log.debug('nf data stream error', { error: e.message }),
      });
    };
    start().catch((e) => log.error('nf observe points failed to start', { error: e.message }));
    return {
      stop() { stopped = true; if (handle) handle.stop(); },
      stats() { return handle ? handle.stats() : { state: 'starting' }; },
      version() { return lastVersion; },
    };
  }

  // -------------------------------------------------------------- commands
  async function startCommand({ name, durationMs, expiresAt } = {}) {
    const body = { name: name || '' };
    let persistent = false;
    let exp = expiresAt !== undefined && expiresAt !== null ? V.msOf(expiresAt) : null;
    if (exp !== null) {
      exp = Math.min(exp, clock.now() + MAX_COMMAND_MS);
      body.expiresAt = V.msToIso(exp);
    } else if (durationMs !== undefined && durationMs !== null) {
      body.duration = V.msToDuration(Math.min(durationMs, MAX_COMMAND_MS));
    } else {
      // "No expiry" is not expressible: the service requires one, <= 24h.
      // Start at the maximum; the caller keeps it alive with extend().
      persistent = true;
      body.duration = V.msToDuration(MAX_COMMAND_MS);
    }
    try {
      const res = await http.post(EP.COMMAND, body);
      return { id: String(res.data.id), expiresAt: V.toMs(res.data.expiresAt), adopted: false, persistent };
    } catch (err) {
      if (!name || !isAlreadyExists(err)) throw wrap(err, 'StartCommand');
      const existing = await getCommand({ name });
      if (!existing) throw wrap(err, 'StartCommand (name in use, but the command was not found)');
      return { id: existing.id, expiresAt: existing.expiresAt, adopted: true, persistent };
    }
  }

  /** GetCommands: the running commands with their active writes (used to see who holds a point). */
  async function listCommands() {
    try {
      const res = await http.get(EP.COMMAND, { params: { pageSize: 1000 } });
      return ((res.data && res.data.commands) || []).map(normalizeCommand).filter(Boolean);
    } catch (err) {
      throw wrap(err, 'GetCommands');
    }
  }

  async function getCommand({ id, name } = {}) {
    if (id !== undefined && id !== null && id !== '') {
      try {
        const res = await http.get(EP.COMMAND_BY_ID(id));
        return normalizeCommand(res.data && res.data.command);
      } catch (err) {
        if (statusOf(err) === 404 || isNotFound(err)) return null;
        throw wrap(err, 'GetCommand');
      }
    }
    if (!name) return null;
    if (state.getByNameSupported) {
      try {
        const res = await http.get(EP.COMMAND_BY_ID(0), { params: { name } });
        const c = normalizeCommand(res.data && res.data.command);
        if (c && c.name === name) return c;
      } catch (err) {
        if (statusOf(err) === 404 || isNotFound(err)) return null;
        state.getByNameSupported = false; // older NF: fall through to the list scan
      }
    }
    // the list scan is what gobac src/udmi does
    const res = await http.get(EP.COMMAND, { params: { pageSize: 1000 } });
    const found = ((res.data && res.data.commands) || []).find((c) => c.name === name);
    return normalizeCommand(found);
  }

  async function writeCommand({ commandId, writes, cancelOnConflict = false, cancelOnError = false, systemPriority }) {
    const body = {
      commandId: String(commandId),
      cancelOnConflict: !!cancelOnConflict,
      cancelOnError: !!cancelOnError,
      writes: writes.map((w) => {
        const o = { point: { uuid: w.uuid, layer: w.layer || '' }, value: V.toHplValue(w.value, undefined, w.type) };
        if (w.priority !== undefined && w.priority !== null) o.systemPriority = String(w.priority);
        if (cancelOnConflict || w.cancelOnConflict) o.cancelOnConflict = true;
        return o;
      }),
    };
    if (systemPriority !== undefined) body.systemPriority = String(systemPriority);
    let res;
    try {
      res = await http.post(EP.COMMAND_WRITE, body);
    } catch (err) {
      throw wrap(err, 'Write');
    }
    const errors = ((res.data && res.data.errors) || []).map((e) => ({
      uuid: e.point && e.point.uuid,
      message: (e.error && e.error.message) || 'write failed',
    }));
    return { errors };
  }

  async function extendCommand(id, expiresAt) {
    const exp = Math.min(V.msOf(expiresAt), clock.now() + MAX_COMMAND_MS);
    try {
      await http.post(EP.COMMAND_BY_ID(id), { id: String(id), newExpiration: V.msToIso(exp) });
    } catch (err) {
      throw wrap(err, 'ExtendCommand');
    }
    return { expiresAt: exp };
  }

  async function clearCommand(id, clears) {
    if (state.clearSupported) {
      try {
        const res = await http.post(EP.COMMAND_CLEAR, {
          commandId: String(id),
          clears: clears.map((c) => ({ point: { uuid: c.uuid, layer: c.layer || '' }, systemPriority: String(c.priority || 0) })),
        });
        return {
          errors: ((res.data && res.data.errors) || []).map((e) => ({ uuid: e.point && e.point.uuid, message: (e.error && e.error.message) || 'clear failed' })),
        };
      } catch (err) {
        const s = statusOf(err);
        if (!(s === 404 || s === 405 || s === 501 || isUnimplemented(err))) throw wrap(err, 'Clear');
        state.clearSupported = false;
        log.warn('nf: command Clear unavailable (NF too old); relinquishing by writing null');
      }
    }
    // Fallback for NF without Clear: a null write relinquishes the slot.
    return writeCommand({
      commandId: id,
      writes: clears.map((c) => ({ uuid: c.uuid, layer: c.layer, value: null, priority: c.priority })),
    });
  }

  async function cancelCommand(id) {
    try {
      await http.delete(EP.COMMAND_BY_ID(id));
    } catch (err) {
      if (statusOf(err) === 404 || isNotFound(err)) return { notFound: true };
      throw wrap(err, 'CancelCommand');
    }
    return {};
  }

  /**
   * ObserveRawCommandActions. `uuid` and `layer` are server filters; `uuids`
   * filters locally on one stream. Resumes from the last version.
   */
  function observeCommands(sel, onAction) {
    let lastVersion = sel.version || '';
    const filter = sel.uuids ? new Set(sel.uuids) : null;
    const params = { wait: true };
    if (sel.layer) params.layer = sel.layer;
    if (sel.uuid) params.uuid = sel.uuid;
    if (sel.commandIds) params.commandIds = sel.commandIds.map(String);
    const handle = openStream({
      http, log, clock, path: EP.COMMAND_ACTIONS,
      params: () => ({ ...params, version: lastVersion || undefined }),
      onMessage: (r) => {
        if (r.version) lastVersion = r.version;
        const a = normalizeAction(r);
        if (filter && !filter.has(a.uuid)) return;
        onAction(a);
      },
      onError: (e) => log.debug('nf command action stream error', { error: e.message }),
    });
    return handle;
  }

  // ----------------------------------------------------------------- files
  const filesRoot = opt.filesRoot || process.cwd();
  const safe = (p) => {
    const full = path.resolve(filesRoot, String(p).replace(/^\/+/, ''));
    if (full !== filesRoot && !full.startsWith(filesRoot + path.sep)) throw new Error(`path escapes app root: ${p}`);
    return full;
  };
  const files = opt.filesMode === 'rest' ? {
    async read(p) {
      const res = await http.get(EP.APP_FILE(opt.appId, p));
      return Buffer.from((res.data && res.data.data) || '', 'base64').toString('utf8');
    },
    async write(p, content) {
      await http.post(EP.APP_FILE(opt.appId, p), { data: Buffer.from(typeof content === 'string' ? content : JSON.stringify(content, null, 2)).toString('base64') });
    },
    async list() { throw new Error('nf.files.list is not available in rest mode'); },
  } : {
    async read(p) {
      try { return await fs.promises.readFile(safe(p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async write(p, content) {
      const full = safe(p);
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      const tmp = `${full}.tmp-${process.pid}`;
      await fs.promises.writeFile(tmp, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2));
      await fs.promises.rename(tmp, full);
    },
    async list(dir) {
      try { return (await fs.promises.readdir(safe(dir))).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    },
    async remove(p) {
      try { await fs.promises.unlink(safe(p)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    },
  };

  return {
    points: { query, upsert, writeData, latest, markStale, observe: observePoints, getById },
    commands: {
      start: startCommand, write: writeCommand, extend: extendCommand, clear: clearCommand,
      cancel: cancelCommand, get: getCommand, list: listCommands, observe: observeCommands,
    },
    files,
    capabilities: () => ({ ...state }),
    MAX_COMMAND_MS,
  };
}

// ------------------------------------------------------------------ helpers

function normalizeCommand(c) {
  if (!c || (!c.id && !c.name)) return null;
  return {
    id: String(c.id),
    name: c.name || '',
    startedAt: V.toMs(c.startedAt),
    expiresAt: V.toMs(c.expiresAt),
    activeWrites: (c.activeWrites || []).map((w) => ({
      uuid: w.point && w.point.uuid,
      layer: w.point && w.point.layer,
      value: V.fromHplValue(w.value).value,
      priority: Number(w.systemPriority || 0),
    })),
    pendingWrites: (c.pendingWrites || []).map((p) => ({
      id: p.id,
      uuid: p.write && p.write.point && p.write.point.uuid,
      priority: Number((p.write && p.write.systemPriority) || 0),
      value: p.write ? V.fromHplValue(p.write.value).value : undefined,
      attempts: p.attempts || 0,
      status: p.status === 1 || p.status === 'PENDING_WRITE_BACKOFF' ? 'BACKOFF' : 'SCHEDULED',
      error: errorText(p.error),
      lastAttempt: V.toMs(p.lastAttempt),
    })),
  };
}

/**
 * Flatten a structured query into dotted GET params
 * (`structuredQuery.field.property=x`). Returns null when the query contains
 * a repeated field (and/or), which query params cannot express.
 */
function flattenQuery(q, prefix) {
  const out = {};
  const walk = (o, p) => {
    for (const [k, v] of Object.entries(o)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) return false;
      if (typeof v === 'object') { if (walk(v, `${p}.${k}`) === false) return false; } else out[`${p}.${k}`] = v;
    }
    return true;
  };
  if (!q || typeof q !== 'object' || walk(q, prefix) === false || !Object.keys(out).length) return null;
  return out;
}

function normalizeAction(r) {
  const type = typeof r.action === 'number'
    ? ['NONE', 'WRITE', 'CLEAR_WRITE', 'CLEAR_WRITEBACK_READ', 'CLEAR_WRITEBACK_WRITE', 'END_COMPLETE', 'EXTEND', 'SCHEDULE_WRITE', 'ZOMBIE_CANCEL'][r.action] || 'NONE'
    : (r.action || 'NONE');
  let value;
  if (r.value && typeof r.value === 'object') {
    if (r.value.normalized || VALUE_ONEOF.some((k) => k in r.value)) value = V.fromHplValue(r.value).value;
    else if (r.value.value !== undefined) value = type === 'EXTEND' ? V.toMs(r.value.value) : r.value.value; // Any(Timestamp) etc.
  }
  return {
    type,
    commandId: r.commandId !== undefined ? String(r.commandId) : undefined,
    uuid: r.point && r.point.uuid,
    layer: r.point && r.point.layer,
    value,
    error: errorText(r.error),
    ts: V.toMs(r.ts),
    version: r.version,
    attempt: r.attempt,
  };
}
/**
 * The text of an NF error. NF nests them (a pending write's error is
 * `{error: {ts, message, error: {'@type': …GenericError, message}}}` on NF 3.10),
 * so look for the first string `message` down the `error` chain.
 */
function errorText(e, depth = 0) {
  if (e === undefined || e === null || e === '') return undefined;
  if (typeof e === 'string') return e;
  if (typeof e !== 'object' || depth > 4) return String(e);
  if (typeof e.message === 'string' && e.message) return e.message;
  for (const k of ['error', 'lastError', 'status']) {
    if (e[k] !== undefined && e[k] !== null) { const t = errorText(e[k], depth + 1); if (t) return t; }
  }
  return JSON.stringify(e);
}

const VALUE_ONEOF = ['null', 'boolean', 'unsigned', 'signed', 'real', 'double', 'characterString', 'octetString'];

function statusOf(err) {
  if (!err) return undefined;
  return err.status ?? (err.response && err.response.status);
}
function grpcMessage(err) {
  const h = err && err.response && err.response.headers;
  return [err && err.message, h && h['grpc-message'], err && err.response && err.response.data && err.response.data.message]
    .filter(Boolean).join(' ');
}
function isAlreadyExists(err) { return statusOf(err) === 409 || /already (exists|running)|ALREADY_EXISTS/i.test(grpcMessage(err)); }
function isNotFound(err) { return /not found|NOT_FOUND/i.test(grpcMessage(err)); }
function isUnimplemented(err) { return /unimplemented|not implemented/i.test(grpcMessage(err)); }
function errText(err) { return grpcMessage(err) || String(err); }
function wrap(err, op) {
  const e = new Error(`${op}: ${errText(err)}`);
  e.code = 'E_NF';
  e.status = statusOf(err);
  e.cause = err;
  e.inactiveCommand = /active command|could not be found|not found/i.test(errText(err));
  return e;
}

async function mapLimit(items, limit, fn) {
  let i = 0;
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

module.exports = { create, flattenQuery, MAX_COMMAND_MS, normalizeAction, normalizeCommand, statusOf, isAlreadyExists, mapLimit };
