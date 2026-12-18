import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);

const ROOT = path.resolve(__dirname, '../..');
const GOBAC = path.resolve(os.homedir(), 'src/git/gobac/src/proto');
const haveGobac = fs.existsSync(path.join(GOBAC, 'normalgw/automation/v1/program.proto'));

/** Load gobac protos with protobufjs (resolving google/* from protobufjs and googleapis). */
function loadProtos() {
  const protobuf = require('protobufjs');
  const roots = [path.join(ROOT, 'node_modules/protobufjs'), GOBAC, path.resolve(os.homedir(), 'src/git/googleapis')];
  const root = new protobuf.Root();
  root.resolvePath = (origin, target) => {
    if (target.startsWith('google/protobuf/') && !target.endsWith('descriptor.proto') && protobuf.common[target.slice('google/protobuf/'.length)]) return target;
    for (const r of roots) {
      const p = path.join(r, target);
      if (fs.existsSync(p)) return p;
    }
    return protobuf.util.path.resolve(origin, target);
  };
  root.loadSync(['normalgw/automation/v1/program.proto']);
  root.resolveAll();
  return root;
}

const WKT_STRING = new Set(['.google.protobuf.Duration', '.google.protobuf.Timestamp', 'google.protobuf.Duration', 'google.protobuf.Timestamp']);

/**
 * Strict protojson shape check: every key must be a field (json or proto name), enums must be
 * known names, nested messages recurse. Mirrors protojson.Unmarshal rejecting unknown fields.
 */
function checkMessage(type, obj, p, errors) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    errors.push(`${p}: expected an object for ${type.fullName}`);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    const field = type.fields[k] || Object.values(type.fields).find((f) => f.options && f.options.json_name === k);
    if (!field) {
      errors.push(`${p}.${k}: unknown field of ${type.fullName}`);
      continue;
    }
    field.resolve();
    const check = (val, q) => {
      if (field.resolvedType && field.resolvedType.values) {
        if (!(val in field.resolvedType.values)) errors.push(`${q}: ${JSON.stringify(val)} is not a ${field.resolvedType.fullName} value`);
      } else if (field.resolvedType) {
        if (WKT_STRING.has(field.resolvedType.fullName)) {
          if (typeof val !== 'string') errors.push(`${q}: expected a string for ${field.resolvedType.fullName}`);
        } else checkMessage(field.resolvedType, val, q, errors);
      } else if (field.type === 'string' && typeof val !== 'string') errors.push(`${q}: expected string`);
      else if (field.type === 'bool' && typeof val !== 'boolean') errors.push(`${q}: expected bool`);
      else if (/int|fixed/.test(field.type) && typeof val !== 'number' && !/^-?\d+$/.test(String(val))) errors.push(`${q}: expected integer`);
    };
    if (field.repeated) {
      if (!Array.isArray(v)) errors.push(`${p}.${k}: expected an array`);
      else v.forEach((x, i) => check(x, `${p}.${k}[${i}]`));
    } else check(v, `${p}.${k}`);
  }
  for (const o of type.oneofsArray || []) {
    const set = o.oneof.filter((n) => n in obj || (type.fields[n] && type.fields[n].name in obj));
    if (set.length > 1) errors.push(`${p}: several members of oneof ${o.name}: ${set.join(', ')}`);
  }
}

const APP_FIELDS = ['id', 'name', 'description', 'runtime', 'compatibilityDate', 'hooks', 'files', 'gitUrl', 'status', 'options', 'layer', 'minNfVersion', 'auth', 'statusMessage'];

describe('app.json and hook definitions', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));

  it('uses only known top-level Application fields and the required values', () => {
    for (const k of Object.keys(app)) expect(APP_FIELDS, `unknown top-level field ${k}`).toContain(k);
    expect(app).toMatchObject({ name: 'MQTT Bridge', runtime: 'RUNTIME_NODE_JS' });
    expect(app.minNfVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(app.auth.apiKey.scopes).toContain('normalgw.hpl.v2.readwrite');
    expect(app.options.map((o) => o.name)).toEqual(['enabled', 'logLevel', 'adminPort', 'siteId', 'siteName']);
  });

  it('declares the single app layer with the driver URL on the default port', () => {
    expect(app.layer.name).toBe('mqtt');
    expect(app.layer.driver.url.write).toBe('http://127.0.0.1:47071/driver/write');
    const port = app.options.find((o) => o.name === 'adminPort').defaultValue.signed;
    expect(app.layer.driver.url.read).toContain(`:${port}/`);
    expect(app.layer.structuredComponents.map((c) => c.name)).toEqual(['integration', 'device', 'topic', 'point']);
    expect(app.layer.components).toBeUndefined();
  });

  it.skipIf(!haveGobac)('decodes strictly as automationv1.Application and Hook (gobac protos)', () => {
    const root = loadProtos();
    const errors = [];
    checkMessage(root.lookupType('normalgw.automation.v1.Application'), app, 'app', errors);
    for (const f of fs.readdirSync(path.join(ROOT, 'hooks-update'))) {
      const hook = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks-update', f), 'utf8'));
      checkMessage(root.lookupType('normalgw.automation.v1.Hook'), hook, f, errors);
    }
    expect(errors).toEqual([]);
    // the checker itself rejects unknown fields
    const bad = [];
    checkMessage(root.lookupType('normalgw.automation.v1.Application'), { name: 'x', logo: 'y', runtime: 'RUNTIME_PYTHON' }, 'app', bad);
    expect(bad).toHaveLength(2);
  });

  it('hooks-update: engine is scheduled every minute with one 512MB runtime; admin is on request', () => {
    const engine = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks-update/engine.json'), 'utf8'));
    const admin = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks-update/admin.json'), 'utf8'));
    expect(engine).toMatchObject({ mode: 'MODE_SCHEDULED', entryPoint: '/hooks/engine.js', points: { noPoints: true }, schedule: { rrule: 'RRULE:FREQ=MINUTELY;INTERVAL=1' }, runtimeConfig: { memoryLimit: 512, maxInstances: 1 } });
    expect(admin).toMatchObject({ mode: 'MODE_ON_REQUEST', entryPoint: '/hooks/admin.js', points: { noPoints: true } });
    for (const f of ['hooks/engine.js', 'hooks/admin.js']) expect(fs.existsSync(path.join(ROOT, f))).toBe(true);
  });
});

describe('hooks', () => {
  const admin = require('../../hooks/admin.js');
  const engines = [];
  afterEach(async () => {
    while (engines.length) await engines.pop().stop();
  });

  it('admin parses UI args (json form and flat form) and wraps results', async () => {
    expect(admin._parseArgs({ action: 'preview', integration: 'e1', inbound: '{"topic":"a"}', json: JSON.stringify({ integration: 'e1', inbound: { topic: 'a' } }) })).toEqual({ action: 'preview', integration: 'e1', inbound: { topic: 'a' } });
    expect(admin._parseArgs({ action: 'x', n: '{"a":1}', content: '{"keep":"text"}' })).toEqual({ action: 'x', n: { a: 1 }, content: '{"keep":"text"}' });
    const r = await admin({ args: { action: 'nope' } });
    expect(r.result).toBe('error');
    expect(JSON.parse(r.message)).toEqual({ error: "unknown action 'nope'" });
  });

  it('admin validate reports YAML and schema errors; mapping actions convert CSV', async () => {
    let r = await admin({ args: { action: 'validate', content: 'a: [1,\n', filename: 'x.yaml' } });
    let body = JSON.parse(r.message);
    expect(body.valid).toBe(false);
    expect(body.errors[0].line).toBeGreaterThan(0);
    r = await admin({ args: { action: 'mapping-import', json: JSON.stringify({ assets: 'device,room\nD1,R1\n' }) } });
    body = JSON.parse(r.message);
    expect(body.mapping.assets).toEqual([{ device: 'D1', room: 'R1' }]);
    r = await admin({ args: { action: 'cleanup', json: '{}' } });
    expect(JSON.parse(r.message).error).toMatch(/confirm/);
    const calls = [];
    r = await admin({ args: { action: 'cleanup', json: '{"confirm":"mqtt"}' }, sdk: { http: { delete: async (u) => { calls.push(u); return {}; } } } });
    expect(calls).toEqual(['/api/v1/point/layers/mqtt']);
  });

  it('admin proxies stateful actions to a running engine', async () => {
    const { Engine } = require('../../lib/engine');
    const nfFake = require('../../lib/nf/fake');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-admin-'));
    const engine = new Engine({ nf: nfFake.create(), root, port: 0, registry: { load: async () => {}, get: () => { throw new Error('none'); } } });
    engines.push(engine);
    await engine.start();
    const r = await admin({ args: { action: 'status', json: JSON.stringify({ messages: 10, audit: 10 }) }, config: { adminPort: engine.port } });
    expect(r.result).toBe('success');
    const body = JSON.parse(r.message);
    expect(body).toMatchObject({ engine: { ok: true }, integrations: [], connections: [], messages: [], audit: [] });
    const r2 = await admin({ args: { action: 'reload' }, config: { adminPort: engine.port } });
    expect(JSON.parse(r2.message)).toMatchObject({ started: [], failed: [] });
    const r3 = await admin({ args: { action: 'status' }, config: { adminPort: 1 } });
    expect(JSON.parse(r3.message).error).toMatch(/engine is not running/);
  });

  it('engine hook starts a singleton in the background and acts as a watchdog', async () => {
    const hook = require('../../hooks/engine.js');
    const port = 40000 + Math.floor(Math.random() * 20000);
    const sdk = { http: { get: async () => ({ data: {} }), post: async () => ({ data: {} }), request: async () => ({ data: {} }) } };
    const cfg = { adminPort: port, logLevel: 'error' };
    let r = JSON.parse((await hook({ sdk, config: cfg })).message);
    expect(r.starting).toBe(true);
    for (let i = 0; i < 100 && hook._state.starting; i++) await new Promise((res) => setTimeout(res, 20));
    expect(hook._state.engine, hook._state.lastError).toBeTruthy();
    r = JSON.parse((await hook({ sdk, config: cfg })).message);
    expect(r).toMatchObject({ running: true, port });
    // a dead engine is restarted
    await hook._state.engine.server.stop();
    r = JSON.parse((await hook({ sdk, config: cfg })).message);
    expect(r.restarting).toBeTruthy();
    for (let i = 0; i < 100 && hook._state.stopping; i++) await new Promise((res) => setTimeout(res, 20));
    r = JSON.parse((await hook({ sdk, config: cfg })).message);
    expect(r.starting).toBe(true);
    for (let i = 0; i < 100 && hook._state.starting; i++) await new Promise((res) => setTimeout(res, 20));
    r = JSON.parse((await hook({ sdk, config: Object.assign({}, cfg, { enabled: false }) })).message);
    expect(r.disabled).toBe(true);
    for (let i = 0; i < 100 && hook._state.stopping; i++) await new Promise((res) => setTimeout(res, 20));
    expect(hook._state.engine).toBe(null);
  });
});

describe('secrets and store', () => {
  const { FileSecrets } = require('../../lib/engine/secrets');
  const { JsonStore } = require('../../lib/engine/store');
  const { createManualClock } = require('../../lib/clock');

  it('file secrets refuse path traversal and round-trip values', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-sec-'));
    const s = new FileSecrets({ dir });
    await s.set('emqx/password', 'p@ss');
    expect(await s.get({ secretRef: 'emqx/password' })).toBe('p@ss');
    expect(await s.list()).toEqual(['emqx/password']);
    for (const bad of ['../x', '/etc/passwd', 'a/../../x', 'a/./b', '', 'a\0b']) expect(() => s.resolvePath(bad), bad).toThrow();
    // a link to a directory outside the secrets dir ('junction' needs no admin rights on Windows)
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-out-'));
    fs.writeFileSync(path.join(outside, 'passwd'), 'x');
    fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
    expect(() => s.resolvePath('link/passwd')).toThrow(/escapes/);
    // a new secret written through the link would land outside too
    expect(() => s.resolvePath('link/new/key.pem')).toThrow(/escapes/);
    await expect(s.set('link/new.txt', 'x')).rejects.toThrow(/escapes/);
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
    await expect(s.get('missing')).rejects.toThrow(/not found/);
  });

  it('store writes are debounced and atomic', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-store-'));
    const file = path.join(dir, 'state', 'x.json');
    const clock = createManualClock(0);
    const st = new JsonStore({ file, clock, debounceMs: 500 });
    await st.load();
    await st.set('a', { n: 1 });
    await st.set('b', 2);
    expect(fs.existsSync(file)).toBe(false);
    clock.advance(500);
    for (let i = 0; i < 20 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 5));
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ a: { n: 1 }, b: 2 });
    await st.del('a');
    await st.close();
    const st2 = await new JsonStore({ file }).load();
    expect(await st2.get('b')).toBe(2);
    expect(st2.keys()).toEqual(['b']);
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
