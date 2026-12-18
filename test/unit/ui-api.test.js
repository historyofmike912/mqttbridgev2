import { describe, it, expect, beforeAll, beforeEach } from 'vitest';

// api.mjs reads window.location at import time; stub a minimal browser environment.
const calls = [];
let routes;
let api;

function res(status, body) {
  return { status, ok: status >= 200 && status < 300, statusText: String(status), text: async () => (body === undefined ? '' : JSON.stringify(body)) };
}

beforeAll(async () => {
  globalThis.window = {
    location: { origin: 'http://nf.test', search: '?applicationId=app1&token=tok', hash: '', pathname: '/api/v1/apps/static/app1/', reload() { calls.push({ reload: true }); } },
  };
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {} };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname + u.search, body: init.body && JSON.parse(init.body), auth: init.headers?.Authorization });
    for (const [re, fn] of routes) {
      const m = (init.method + ' ' + u.pathname + u.search).match(re);
      if (m) return fn(m, init);
    }
    return res(404, { message: 'no route' });
  };
  api = await import('../../static/js/api.mjs');
});

beforeEach(() => { calls.length = 0; });

describe('ui api: config and files', () => {
  it('reads applicationId and token from the URL', () => {
    expect(api.config).toMatchObject({ applicationId: 'app1', token: 'tok', origin: 'http://nf.test' });
  });
  it('reads and writes files as base64, and treats NF 500 "error reading file" as not found', async () => {
    routes = [
      [/^GET \/api\/v1\/apps\/app1\/files\/local\/a\.json$/, () => res(200, { data: Buffer.from('{"x":"°"}').toString('base64'), totalCount: '9' })],
      [/^GET \/api\/v1\/apps\/app1\/files\/local\/missing$/, () => res(500, { code: 13, message: 'error reading file' })],
      [/^POST \/api\/v1\/apps\/app1\/files\//, () => res(200, {})],
    ];
    expect(await api.files.readJson('local/a.json')).toEqual({ x: '°' });
    expect(await api.files.readOptional('local/missing', 'dflt')).toBe('dflt');
    await api.files.write('local/secrets/c/ca.pem', 'PEM ✓');
    const w = calls.find((c) => c.method === 'POST');
    expect(w.path).toBe('/api/v1/apps/app1/files/local/secrets/c/ca.pem');
    expect(Buffer.from(w.body, 'base64').toString()).toBe('PEM ✓');
    expect(w.auth).toBe('Bearer tok');
  });
  it('lists files from Application.files', async () => {
    routes = [[/^GET \/api\/v1\/apps\/app1$/, () => res(200, { applications: [{ id: 'app1', hooks: [], files: [{ path: '/local/connections/a.json', size: '3' }, { path: '/static/index.html' }] }] })]];
    expect((await api.files.list('local/connections/')).map((f) => f.path)).toEqual(['local/connections/a.json']);
  });
});

describe('ui api: admin hook', () => {
  const appWithHook = () => res(200, { applications: [{ id: 'app1', files: [], hooks: [{ id: 'uuid-engine', name: 'engine' }, { id: 'uuid-admin', name: 'admin' }] }] });

  it('encodes args as map<string,string> plus a json copy', () => {
    expect(api.encodeHookArgs('preview', { integration: 'i', inbound: { topic: 't' }, n: 3, skip: undefined }))
      .toEqual({ action: 'preview', integration: 'i', inbound: '{"topic":"t"}', n: '3', json: '{"integration":"i","inbound":{"topic":"t"},"n":3}' });
  });

  it('resolves the hook UUID by name, starts it and polls results until success', async () => {
    let polls = 0;
    routes = [
      [/^GET \/api\/v1\/apps\/app1$/, appWithHook],
      [/^POST \/api\/v1\/apps\/app1\/hooks\/uuid-admin$/, () => res(200, { pid: '7', groups: [''] })],
      [/^GET \/api\/v1\/apps\/app1\/hooks\/uuid-admin\/results\?pid=7/, () => (++polls < 3
        ? res(200, { results: [{ pid: '7', state: 'STATE_RUNNING' }] })
        : res(200, { results: [{ pid: '7', state: 'STATE_SUCCESS', returnValue: '{"ok":true,"n":2}' }] }))],
    ];
    expect(await api.admin('status', { messages: 10 })).toEqual({ ok: true, n: 2 });
    expect(polls).toBe(3);
    const start = calls.find((c) => c.method === 'POST');
    expect(start.body).toMatchObject({ action: 'status', messages: '10' });
    // cached hook id: a second call does not refetch the application
    calls.length = 0;
    polls = 5;
    await api.admin('status');
    expect(calls.some((c) => c.path === '/api/v1/apps/app1')).toBe(false);
  });

  it('surfaces hook error states with the run events', async () => {
    routes = [
      [/^POST \/api\/v1\/apps\/app1\/hooks\/uuid-admin$/, () => res(200, { pid: '8' })],
      [/^GET \/api\/v1\/apps\/app1\/hooks\/uuid-admin\/results\?pid=8/, () => res(200, { results: [{ pid: '8', state: 'STATE_ERROR', error: { message: 'boom' } }] })],
      [/^GET \/api\/v1\/apps\/app1\/hooks\/uuid-admin\/events\?pid=8/, () => res(200, { events: [{ message: 'stack line' }] })],
    ];
    const err = await api.admin('validate').catch((e) => e);
    expect(err.message).toMatch(/boom/);
    expect(err.code).toBe('HOOK_ERROR');
    expect(err.body.logs).toEqual(['stack line']);
  });

  it('times out', async () => {
    routes = [
      [/^POST \/api\/v1\/apps\/app1\/hooks\/uuid-admin$/, () => res(200, { pid: '9' })],
      [/results\?pid=9/, () => res(200, { results: [] })],
    ];
    const err = await api.admin('reload', {}, { timeoutMs: 200 }).catch((e) => e);
    expect(err.code).toBe('TIMEOUT');
  });

  it('re-resolves the hook id when the cached one is gone', async () => {
    let first = true;
    routes = [
      [/^POST \/api\/v1\/apps\/app1\/hooks\/uuid-admin$/, () => (first ? (first = false, res(404, { message: 'hook not found' })) : res(200, { pid: '10' }))],
      [/^GET \/api\/v1\/apps\/app1$/, appWithHook],
      [/results\?pid=10/, () => res(200, { results: [{ pid: '10', state: 'STATE_SUCCESS', returnValue: '[1]' }] })],
    ];
    expect(await api.admin('list-protocols')).toEqual([1]);
  });

  it('reloads once on 401', async () => {
    routes = [[/^GET \/api\/v1\/apps\/app1\/files\/x$/, () => res(401, {})]];
    const err = await api.files.read('x').catch((e) => e);
    expect(err.status).toBe(401);
    expect(calls.some((c) => c.reload)).toBe(true);
  });
});
