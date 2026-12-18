'use strict';
/**
 * On-request admin hook (internals §9), matching the UI contract in static/js/api.mjs.
 *
 * Args: StartHook args are map<string,string>. The UI sends {action, <key>: string|JSON, json:
 * JSON.stringify(wholeArgs)}; we read `args.json` when present, else the flat args (JSON-looking
 * values decoded). Result: {result: "success", message: JSON.stringify(payload)}; on failure
 * {result: "error", message: JSON.stringify({error})}.
 *
 * Stateless, in-process:
 *   validate {content, filename} | {integration}       → {valid, errors:[{path, message, line?}], warnings?}
 *   import-protocol {content, filename, force?}         → {ok, id, version, path, errors}
 *   export-protocol {id, version?, flatten?}            → {yaml}
 *   fixtures {id, version?} | {path}                    → {results:[{name, ok, diff, errors, role, route}]}
 *   check-draft {content}                               → {ok, valid, metadata, errors, warnings, routes, fixtures:[{…, actual, line}]}
 *                                                         (nothing is saved; the Editor tab calls it as you type)
 *   list-protocols                                      → [{id, name, version, source, path, valid, errors, roles, parameters, connection, routes}]
 *   test-connection {connection} | {profile}            → {ok, stages:[{stage, ok, ms, detail}]}
 *   docs {name?}                                        → {name, text}
 *   cleanup {confirm: "mqtt"}                           → deletes the app's "mqtt" layer (points keep their data)
 *   mapping-import / mapping-export                     → CSV / .xlsx (base64) ⇄ mapping (lib/mapping)
 * Stateful, proxied to the engine (http://127.0.0.1:<adminPort>/admin/*):
 *   status {messages?, audit?} | preview {...} | reload | messages | reset-pinned {integration, uuids?}
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
// Required lazily (like the rest of lib/), so status/preview still work if a dependency is missing.
const parseProtocolText = (text) => require('../lib/protocol/source').parseProtocolText(text);
const lineOf = (doc, p) => require('../lib/protocol/source').lineOf(doc, p);

const APP_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PORT = 47071;
const PROXY_TIMEOUT_MS = 50000;
const APP_LAYER = 'mqtt';
const PROXIED = new Set(['status', 'preview', 'reload', 'messages', 'reset-pinned']);

/** @param {any} v */
function parseMaybeJson(v) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (s.startsWith('{') || s.startsWith('[') || s === 'true' || s === 'false' || s === 'null') {
    try {
      return JSON.parse(s);
    } catch {
      return v;
    }
  }
  return v;
}

/** @param {Record<string, string>} raw */
function parseArgs(raw) {
  if (raw && typeof raw.json === 'string' && raw.json) {
    try {
      const obj = JSON.parse(raw.json);
      if (obj && typeof obj === 'object') return Object.assign({}, obj, { action: raw.action || obj.action });
    } catch { /* fall back to flat args */ }
  }
  const a = {};
  const textual = new Set(['content', 'filename', 'templates', 'assets', 'point_templates', 'definition', 'xlsx']);
  for (const [k, v] of Object.entries(raw || {})) if (k !== 'json') a[k] = textual.has(k) ? v : parseMaybeJson(v);
  return a;
}

function behaviorRegistry() {
  try {
    return require('../lib/behaviors');
  } catch {
    return undefined;
  }
}

function registry() {
  const { ProtocolRegistry } = require('../lib/protocol');
  let behaviors;
  try {
    behaviors = require('../lib/behaviors');
  } catch {
    behaviors = undefined;
  }
  return new ProtocolRegistry({ dirs: [path.join(APP_ROOT, 'protocols'), path.join(APP_ROOT, 'local', 'protocols')], behaviors }).loadSync();
}

/**
 * @param {number} port @param {string} action @param {any} body
 * @returns {Promise<any>}
 */
function proxy(port, action, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = http.request({ host: '127.0.0.1', port, path: `/admin/${action}`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }, timeout: PROXY_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        let obj;
        try {
          obj = txt ? JSON.parse(txt) : {};
        } catch {
          obj = { error: txt };
        }
        if (res.statusCode && res.statusCode >= 400) reject(Object.assign(new Error(obj.error || `engine returned ${res.statusCode}`), { status: res.statusCode }));
        else resolve(obj);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`engine admin API timed out after ${PROXY_TIMEOUT_MS}ms`)));
    req.on('error', (e) => {
      const err = /** @type {NodeJS.ErrnoException} */ (e);
      reject(err.code === 'ECONNREFUSED' ? new Error(`engine is not running (nothing listening on 127.0.0.1:${port}); it starts within a minute of install or restart`) : err);
    });
    req.end(data);
  });
}

/** @param {any} reg @param {any} e registry list entry */
function describeProtocol(reg, e) {
  const out = Object.assign({}, e, { roles: [], parameters: [], connection: {}, routes: {} });
  let d = null;
  try {
    const ent = reg.find(e.id, e.version, { rawOnly: true });
    d = (ent && (ent.resolved || (ent.compiled && ent.compiled.definition) || ent.raw)) || null;
  } catch {
    d = null;
  }
  if (!d) return out;
  const names = (list) => (Array.isArray(list) ? list.map((r, i) => r.name || `route${i}`) : []);
  out.description = d.metadata && d.metadata.description;
  out.tags = (d.metadata && d.metadata.tags) || [];
  out.roles = Object.keys(d.roles || {});
  out.parameters = d.parameters || [];
  out.connection = d.connection || {};
  if (d.roles && d.roles.host) out.routes.host = { inbound: names(d.roles.host.inbound), writes: !!d.roles.host.writes };
  if (d.roles && d.roles.edge) out.routes.edge = { outbound: names(d.roles.edge.outbound), inbound: names(d.roles.edge.inbound) };
  out.behaviors = {};
  for (const r of out.roles) out.behaviors[r] = Object.keys((d.roles[r] && d.roles[r].behaviors) || {});
  return out;
}

/** @param {string} p relative path inside the app; refuses traversal */
function appPath(p) {
  const abs = path.resolve(APP_ROOT, String(p).replace(/^\/+/, ''));
  if (!abs.startsWith(APP_ROOT + path.sep)) throw new Error(`path escapes the app directory: ${p}`);
  return abs;
}

/**
 * Stateless actions.
 * @param {string} action @param {Record<string, any>} a @param {any} [sdk]
 */
async function local(action, a, sdk, config) {
  switch (action) {
    case 'list-protocols': {
      const reg = registry();
      return reg.list().map((e) => describeProtocol(reg, e));
    }

    case 'validate': {
      if (a.integration) {
        const { validateIntegration } = require('../lib/engine/validate');
        return validateIntegration({ root: APP_ROOT, id: String(a.integration), registry: registry() });
      }
      const text = a.content ?? a.definition;
      if (text === undefined) throw new Error('validate: content or integration is required');
      const parsed = parseProtocolText(text);
      if (parsed.error) return { valid: false, errors: [parsed.error] };
      const { validateDefinition } = require('../lib/protocol');
      const r = validateDefinition(parsed.obj, { registry: registry(), behaviors: behaviorRegistry() });
      return { valid: !!r.valid, errors: (r.errors || []).map((e) => ({ path: e.path || '', message: e.message, line: lineOf(parsed.doc, e.path) })) };
    }

    case 'check-draft': {
      const text = a.content ?? a.definition;
      if (text === undefined) throw new Error('check-draft: content is required');
      const { checkDraft } = require('../lib/engine/draft');
      return checkDraft(String(text), { registry: registry(), behaviors: behaviorRegistry(), timeoutMs: 10000 });
    }

    case 'import-protocol': {
      const text = a.content ?? a.definition;
      if (text === undefined) throw new Error('import-protocol: content is required');
      const parsed = parseProtocolText(text);
      if (parsed.error) return { ok: false, errors: [parsed.error] };
      const obj = parsed.obj || {};
      const id = obj.metadata && obj.metadata.id;
      const version = obj.metadata && obj.metadata.version;
      if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) return { ok: false, id, version, errors: [{ path: 'metadata.id', message: 'metadata.id is missing or invalid' }] };
      if (!version || !/^[0-9A-Za-z.+-]+$/.test(String(version))) return { ok: false, id, version, errors: [{ path: 'metadata.version', message: 'metadata.version is missing or invalid' }] };
      const { validateDefinition } = require('../lib/protocol');
      const v = validateDefinition(obj, { registry: registry(), behaviors: behaviorRegistry() });
      const errors = (v.errors || []).map((e) => ({ path: e.path || '', message: e.message, line: lineOf(parsed.doc, e.path) }));
      if (!v.valid && !(a.force === true || a.force === 'true')) return { ok: false, id, version, errors };
      const dir = path.join(APP_ROOT, 'local', 'protocols');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${id}-${version}.yaml`);
      const isJson = String(text).trim().startsWith('{');
      fs.writeFileSync(file, isJson ? require('yaml').stringify(obj) : String(text));
      return { ok: true, id, version, path: path.relative(APP_ROOT, file), valid: !!v.valid, errors };
    }

    case 'export-protocol': {
      if (!a.id) throw new Error('export-protocol: id is required');
      return { yaml: registry().exportDefinition(String(a.id), { flatten: a.flatten === true || a.flatten === 'true', version: a.version || undefined }) };
    }

    case 'fixtures': {
      const { runFixtures } = require('../lib/engine');
      const reg = registry();
      let compiled;
      if (a.id) compiled = reg.get(String(a.id), a.version || undefined);
      else if (a.path) {
        const e = reg.addFile(appPath(a.path));
        if (!e || !e.valid) return { results: [{ name: '(definition)', ok: false, diff: [], errors: ((e && e.errors) || [{ message: 'invalid definition' }]).map((x) => `${x.path || ''} ${x.message}`.trim()) }] };
        compiled = e.compiled;
      } else throw new Error('fixtures: id or path is required');
      const results = await runFixtures(compiled, { only: a.only ? String(a.only).split(',') : undefined });
      return { results };
    }

    case 'test-connection': {
      // Normally answered by the running engine (it knows the live session); this in-process path
      // is the fallback when the engine is not running.
      const C = require('../lib/connection');
      let profile = a.profile;
      if (!profile && a.connection) {
        if (!/^[A-Za-z0-9._-]+$/.test(String(a.connection))) throw new Error('test-connection: invalid connection id');
        profile = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'local', 'connections', `${a.connection}.json`), 'utf8'));
      }
      if (!profile) throw new Error('test-connection: connection is required');
      const dir = path.join(APP_ROOT, 'local', 'secrets');
      const secrets = typeof C.createFileSecrets === 'function' ? C.createFileSecrets(dir) : new (require('../lib/engine/secrets').FileSecrets)({ dir });
      const { runTestConnection } = require('../lib/engine/test-connection');
      const { siteInfo } = require('../lib/engine/site');
      let integration;
      try {
        const idir = path.join(APP_ROOT, 'local', 'integrations');
        for (const f of fs.readdirSync(idir).filter((x) => x.endsWith('.json')).sort()) {
          const c = JSON.parse(fs.readFileSync(path.join(idir, f), 'utf8'));
          if (c.connection === profile.id && c.enabled !== false) { integration = Object.assign({ id: f.replace(/\.json$/, '') }, c); break; }
        }
      } catch { /* no integrations */ }
      return runTestConnection({ connection: C, profile, secrets, site: siteInfo(config || {}), integration, live: null, testTopic: a.testTopic, timeoutMs: Math.min(Number(a.timeoutMs) || 20000, 50000) });
    }

    case 'docs': {
      const name = a.name ? String(a.name) : 'AGENTS';
      if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('docs: invalid name');
      for (const f of [path.join(APP_ROOT, `${name}.md`), path.join(APP_ROOT, 'docs', `${name}.md`)]) {
        if (fs.existsSync(f)) return { name, path: path.relative(APP_ROOT, f), text: fs.readFileSync(f, 'utf8') };
      }
      throw new Error(`docs: ${name} not found`);
    }

    case 'cleanup': {
      if (a.confirm !== APP_LAYER) throw new Error(`cleanup deletes the "${APP_LAYER}" layer; pass {confirm: "${APP_LAYER}"} to proceed`);
      if (!sdk || !sdk.http) throw new Error('cleanup: NF API is not available to this hook');
      // DeleteLayer drops the layer and its index (FT.DROP … KEEPDOCS); point data is kept.
      await sdk.http.delete(`/api/v1/point/layers/${APP_LAYER}`);
      return { ok: true, deleted: APP_LAYER };
    }

    case 'mapping-import': {
      const { importMapping, fromWorkbook, importXlsx } = require('../lib/mapping');
      // the MQTT Mapping workbook itself, as base64
      if (a.xlsx) return importXlsx(Buffer.from(String(a.xlsx), 'base64'));
      if (a.workbook) return fromWorkbook(a.workbook);
      return importMapping({ templates: a.templates, assets: a.assets, pointTemplates: a.point_templates ?? a.pointTemplates });
    }

    case 'mapping-export': {
      const { exportMapping, toWorkbook } = require('../lib/mapping');
      const mapping = a.mapping || {};
      return a.format === 'workbook' ? toWorkbook(mapping) : exportMapping(mapping);
    }

    default:
      throw new Error(`unknown action '${action}'`);
  }
}

/**
 * @param {{args?: Record<string, string>, config?: any, sdk?: any}} params
 */
module.exports = async ({ args, config, sdk } = {}) => {
  const a = parseArgs(args || {});
  const action = String(a.action || 'status');
  const port = Number((config && config.adminPort) || process.env.MQTT_BRIDGE_PORT) || DEFAULT_PORT;
  try {
    let payload;
    if (PROXIED.has(action)) {
      const body = Object.assign({}, a);
      delete body.action;
      payload = await proxy(port, action, body);
    } else if (action === 'test-connection') {
      // the engine knows whether a live session uses this profile; fall back when it is down
      const body = Object.assign({}, a);
      delete body.action;
      try {
        payload = await proxy(port, action, body);
      } catch (e) {
        if (!/engine is not running/.test(e.message)) throw e;
        payload = await local(action, a, sdk, config);
      }
    } else {
      payload = await local(action, a, sdk, config);
    }
    return { result: 'success', message: JSON.stringify(payload === undefined ? null : payload) };
  } catch (e) {
    return { result: 'error', message: JSON.stringify({ error: e && e.message ? e.message : String(e) }) };
  }
};

module.exports._local = local;
module.exports._proxy = proxy;
module.exports._parseArgs = parseArgs;
