// NF REST access for the nf-mqtt-bridge UI. This is the ONLY module that knows NF endpoint shapes.
//
// Endpoints (from gobac src/proto/normalgw/automation/v1/program.proto google.api.http):
//   ReadFile          GET    /api/v1/apps/{id}/files/{path}           -> {data: <base64 bytes>, totalCount}
//   WriteFile         POST   /api/v1/apps/{id}/files/{path}  body: data (bytes => JSON base64 string)
//   DeleteFile        DELETE /api/v1/apps/{id}/files/{path}
//   GetApplications   GET    /api/v1/apps/{name}                       -> {applications: [{…, files: [{path, mtime, size}]}]}
//                     (there is no ListFiles RPC; the file list comes from Application.files)
//   RestartApplication PATCH /api/v1/apps/{id}/restart
//   StartHook         POST   /api/v1/apps/{id}/hooks/{hookId}  body: args (map<string,string>) -> {pid, groups, error}
//                     hookId is a UUID, resolved from GET /api/v1/apps/{id} -> applications[0].hooks[] by name.
//   GetHookResults    GET    /api/v1/apps/{id}/hooks/{hookId}/results?pid=…  -> {results: [HookResult]}
//                     HookResult.returnValue is the string the hook returned via InvokeSuccess(message).
//
// StartHook is asynchronous (verified on NF 3.10.9-1): it returns a pid and the result is polled.
// The admin hook returns InvokeSuccess(JSON.stringify(result)). Hook args are map<string,string>, so
// non-string argument values are JSON-encoded, and the whole argument object is also sent as `json`.

import { base64ToUtf8, utf8ToBase64 } from './lib/format.mjs';

export const ADMIN_HOOK_NAME = 'admin';
const FINAL_STATES = new Set(['STATE_SUCCESS', 'STATE_ERROR', 'STATE_ABORTED', 'STATE_STOPPED', 'STATE_SKIPPED', 6, 4, 5, 3, 9]);
const OK_STATES = new Set(['STATE_SUCCESS', 6]);

function readParam(name) {
  const q = new URLSearchParams(window.location.search);
  let v = q.get(name);
  if (!v && window.location.hash) v = new URLSearchParams(window.location.hash.slice(1)).get(name);
  return v || null;
}

export const config = {
  origin: window.location.origin,
  token: readParam('token') || readParam('auth_token'),
  applicationId:
    readParam('applicationId') ||
    (window.location.pathname.match(/\/api\/v1\/apps\/static\/([^/]+)\//) || [])[1] ||
    null,
};

export class ApiError extends Error {
  constructor(message, { status, body, code } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.code = code;
  }
}

/** Reload once to get a fresh token; avoid reload loops when the token is simply not accepted. */
function handleAuthFailure(status) {
  let last = 0;
  try { last = Number(sessionStorage.getItem('nfmb.authReload') || 0); } catch { /* storage blocked */ }
  if (Date.now() - last > 30_000) {
    try { sessionStorage.setItem('nfmb.authReload', String(Date.now())); } catch { /* ignore */ }
    window.location.reload();
  }
  throw new ApiError(status === 401 ? 'Not authenticated (token expired?)' : 'Permission denied', { status });
}

/**
 * @param {string} method
 * @param {string} path  absolute API path, e.g. /api/v1/apps
 * @param {{body?: any, signal?: AbortSignal}} [opts]
 */
export async function request(method, path, opts = {}) {
  const headers = { Accept: 'application/json' };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(config.origin + path, { method, headers, body, signal: opts.signal });
  if (res.status === 401 || res.status === 403) handleAuthFailure(res.status);
  const text = await res.text();
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  if (!res.ok) {
    const msg = (json && (json.message || json.error)) || text || res.statusText;
    throw new ApiError(`${method} ${path}: ${res.status} ${msg}`.trim(), { status: res.status, body: json ?? text, code: json?.code });
  }
  return json ?? (text ? text : {});
}

const appBase = () => {
  if (!config.applicationId) throw new ApiError('No applicationId in the page URL');
  return `/api/v1/apps/${encodeURIComponent(config.applicationId)}`;
};

const encPath = (p) => String(p).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');

// ---------------------------------------------------------------- files

/** True when an error means "file does not exist". NF ReadFile currently returns 500 "error reading file" for that. */
export function isNotFound(err) {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 404) return true;
  const msg = typeof err.body === 'string' ? err.body : err.body?.message || '';
  return err.status === 500 && /error reading file|does not exist|no such file/i.test(msg);
}

export const files = {
  /** @returns {Promise<string>} UTF-8 contents; throws ApiError (use isNotFound) */
  async read(path) {
    const r = await request('GET', `${appBase()}/files/${encPath(path)}`);
    if (r && typeof r.data === 'string') return base64ToUtf8(r.data);
    if (r && r.data === undefined && r.totalCount !== undefined) return ''; // empty file (proto3 omits empty bytes)
    if (typeof r === 'string') return r;
    return '';
  },
  /** Read, returning `fallback` when the file does not exist. */
  async readOptional(path, fallback = null) {
    try { return await files.read(path); } catch (e) { if (isNotFound(e)) return fallback; throw e; }
  },
  async readJson(path, fallback = null) {
    const t = await files.readOptional(path, null);
    if (t === null || t.trim() === '') return fallback;
    try { return JSON.parse(t); } catch (e) { throw new ApiError(`${path}: invalid JSON (${e.message})`); }
  },
  async write(path, content) {
    invalidateAppCache();
    return request('POST', `${appBase()}/files/${encPath(path)}`, { body: utf8ToBase64(content) });
  },
  async writeJson(path, obj) {
    return files.write(path, JSON.stringify(obj, null, 2) + '\n');
  },
  async remove(path) {
    invalidateAppCache();
    return request('DELETE', `${appBase()}/files/${encPath(path)}`);
  },
  /** List file paths (without a leading slash) under a directory prefix, e.g. "local/connections/". */
  async list(prefix = '') {
    const app = await getApplication();
    const p = prefix.replace(/^\/+/, '');
    return (app?.files || [])
      .map((f) => ({ path: String(f.path || '').replace(/^\/+/, ''), size: Number(f.size || 0), mtime: f.mtime }))
      .filter((f) => f.path.startsWith(p));
  },
};

// ---------------------------------------------------------------- application

let appCache = null;
let appCacheAt = 0;
function invalidateAppCache() { appCache = null; }

export async function getApplication({ fresh = false } = {}) {
  if (!fresh && appCache && Date.now() - appCacheAt < 3000) return appCache;
  const r = await request('GET', `/api/v1/apps/${encodeURIComponent(config.applicationId)}`);
  appCache = (r.applications || []).find((a) => a.id === config.applicationId) || (r.applications || [])[0] || null;
  appCacheAt = Date.now();
  return appCache;
}

export async function restartApplication({ runtimesOnly = false } = {}) {
  return request('PATCH', `${appBase()}/restart`, { body: { runtimesOnly } });
}

// ---------------------------------------------------------------- admin hook
// Live-verified on NF 3.10.9-1: StartHook returns {pid}; poll GetHookResults?pid= until
// results[0].state is final; results[0].returnValue is the JSON string the hook returned.
// The hook id in the URL is a UUID: resolve it from Application.hooks by name "admin".

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let adminHookId = null;

/** Resolve (and cache) the UUID of the hook named ADMIN_HOOK_NAME. */
export async function resolveHookId(name = ADMIN_HOOK_NAME, { fresh = false } = {}) {
  if (adminHookId && !fresh && name === ADMIN_HOOK_NAME) return adminHookId;
  const app = await getApplication({ fresh: true });
  const hook = (app?.hooks || []).find((x) => x.name === name) ||
    (app?.hooks || []).find((x) => String(x.entryPoint || x.entry_point || '').replace(/^.*\//, '').replace(/\.js$/, '') === name) ||
    (app?.hooks || []).find((x) => x.id === name);
  if (!hook) throw new ApiError(`Hook "${name}" not found in application ${config.applicationId}`, { code: 'NO_HOOK' });
  if (name === ADMIN_HOOK_NAME) adminHookId = hook.id;
  return hook.id;
}

/** map<string,string> encoding for StartHook args. */
export function encodeHookArgs(action, args = {}) {
  const out = { action };
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  out.json = JSON.stringify(args);
  return out;
}

function parseReturn(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** Best-effort hook output for a failed run (events of that pid). */
async function hookEvents(hookId, pid) {
  try {
    const r = await request('GET', `${appBase()}/hooks/${hookId}/events?${new URLSearchParams({ pid })}`);
    return (r?.events || []).map((e) => e.message).filter(Boolean).slice(-20);
  } catch { return []; }
}

/**
 * Run an admin action and return its parsed JSON result.
 * @param {string} action status | validate | preview | test-connection | reload | list-protocols |
 *   export-protocol | import-protocol | fixtures | docs
 * @param {object} [args]
 * @param {{timeoutMs?: number}} [opts]
 */
export async function admin(action, args = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let hookId = await resolveHookId();
  let start;
  try {
    start = await request('POST', `${appBase()}/hooks/${hookId}`, { body: encodeHookArgs(action, args) });
  } catch (e) {
    if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 400)) throw e;
    hookId = await resolveHookId(ADMIN_HOOK_NAME, { fresh: true }); // hook re-created (app upgrade)
    start = await request('POST', `${appBase()}/hooks/${hookId}`, { body: encodeHookArgs(action, args) });
  }
  if (start?.error?.message) throw new ApiError(`admin ${action}: ${start.error.message}`);
  if (start && (start.returnValue !== undefined || start.result !== undefined)) return parseReturn(start.returnValue ?? start.result);
  const pid = start?.pid;
  if (!pid) throw new ApiError(`admin ${action}: StartHook returned no pid`);
  const deadline = Date.now() + timeoutMs;
  let delay = 50;
  while (Date.now() < deadline) {
    await sleep(delay);
    delay = Math.min(delay * 2, 1000);
    const q = new URLSearchParams({ pid, pageSize: '10' });
    const r = await request('GET', `${appBase()}/hooks/${hookId}/results?${q}`);
    const results = (r?.results || []).filter((x) => !x.pid || x.pid === pid);
    const done = results.find((x) => FINAL_STATES.has(x.state));
    if (!done) continue;
    if (!OK_STATES.has(done.state)) {
      const msg = done.error?.message || done.returnValue || String(done.state);
      const logs = await hookEvents(hookId, pid);
      throw new ApiError(`admin ${action} failed (${done.state}): ${msg}`, { body: { ...done, logs }, code: 'HOOK_ERROR' });
    }
    const value = parseReturn(done.returnValue);
    return value;
  }
  throw new ApiError(`admin ${action}: timed out after ${Math.round(timeoutMs / 1000)}s`, { code: 'TIMEOUT' });
}
