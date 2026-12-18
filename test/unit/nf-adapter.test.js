import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { PassThrough } from 'stream';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const nfMod = require('../../lib/nf');
const EP = require('../../lib/nf/endpoints');
const { createManualClock } = require('../../lib/clock');

const settle = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** axios-like double. handlers: {'POST /path': (body, cfg) => data | throws} */
function mockHttp(handlers) {
  const calls = [];
  const run = async (method, url, body, cfg) => {
    calls.push({ method, url, body, cfg });
    const h = handlers[`${method} ${url}`] || handlers[`${method} *`];
    if (!h) { const e = new Error(`404 ${method} ${url}`); e.status = 404; throw e; }
    const data = await h(body, cfg, calls.length);
    return { status: 200, data };
  };
  return {
    calls,
    get: (url, cfg) => run('GET', url, undefined, cfg),
    post: (url, body, cfg) => run('POST', url, body, cfg),
    delete: (url, cfg) => run('DELETE', url, undefined, cfg),
  };
}
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const nullLog = { debug() {}, info() {}, warn() {}, error() {} };

describe('nf adapter: points', () => {
  it('queries with paging, SPLIT format and re-reads base-layer results by id', async () => {
    const http = mockHttp({
      [`POST ${EP.POINT_QUERY}`]: (b) => ({
        totalCount: '3',
        points: b.pageOffset === 0
          ? [{ uuid: 'a', splitAttrs: [{ layer: 'model', attrs: { class: 'x' } }] }, { uuid: 'b', splitAttrs: [{ layer: 'model', attrs: {} }] }]
          : [{ uuid: 'c', splitAttrs: [{ layer: 'model', attrs: {} }] }],
      }),
      [`GET ${EP.POINTS_BY_ID}`]: (_, cfg) => ({
        points: cfg.params.uuids.map((u) => ({ uuid: u, name: u.toUpperCase(), splitAttrs: [{ layer: 'hpl:bacnet:1', attrs: { device_id: '7' } }, { layer: 'model', attrs: { class: 'x' } }], latestValue: { real: 1, ts: '2026-01-01T00:00:00Z' } })),
      }),
    });
    const nf = nfMod.create({ http, log: nullLog, options: { pageSize: 2 } });
    const pts = await nf.points.query({ field: { property: 'class', text: 'x' } }, { layer: 'model' });
    expect(pts.map((p) => p.uuid)).toEqual(['a', 'b', 'c']);
    expect(pts[0]).toMatchObject({ name: 'A', layer: 'hpl:bacnet:1', attrs: { device_id: '7', 'model.class': 'x' }, class: 'x', value: 1 });
    const q = http.calls.filter((c) => c.url === EP.POINT_QUERY);
    expect(q[0].body).toMatchObject({ layer: 'model', responseFormat: 'LAYERS_SPLIT', structuredQuery: { field: { property: 'class', text: 'x' } }, pageOffset: 0, pageSize: 2 });
    expect(q[1].body.pageOffset).toBe(2);
    const byId = http.calls.find((c) => c.url === EP.POINTS_BY_ID);
    expect(byId.cfg.params.layer).toBe('');
    expect(byId.cfg.paramsSerializer(byId.cfg.params)).toContain('uuids=a&uuids=b&uuids=c');
  });

  it('upserts in the UpdatePoints shape', async () => {
    const http = mockHttp({ [`POST ${EP.POINTS_UPDATE}`]: () => ({ results: [] }) });
    const nf = nfMod.create({ http, log: nullLog });
    await nf.points.upsert([{ uuid: 'u', layer: 'hpl:mqtt:x', name: 'n', parentName: 'dev', attrs: { a: 1, o: { k: 1 } }, units: 'DEGREES_CELSIUS', enum: ['off', 'on'], writable: true, hplDriver: 'hpl:mqtt:x' }]);
    expect(http.calls[0].body.points[0]).toEqual({
      uuid: 'u', layer: 'hpl:mqtt:x', name: 'n', parentName: 'dev', attrs: { a: '1', o: '{"k":1}', writable: 'true' },
      units: 'DEGREES_CELSIUS', enum: { values: ['off', 'on'] }, hplDriver: 'hpl:mqtt:x', pointType: 'POINT',
    });
  });

  it('coalesces writeData into one batched AddData call per layer', async () => {
    const http = mockHttp({ [`POST ${EP.POINTS_DATA_BATCH}`]: () => ({ success: true }) });
    const nf = nfMod.create({ http, log: nullLog });
    const p1 = nf.points.writeData([{ uuid: 'a', layer: 'L', values: [{ ts: 1000, value: 1.5 }] }]);
    const p2 = nf.points.writeData([{ uuid: 'a', layer: 'L', values: [{ ts: 2000, value: 2 }] }, { uuid: 'b', layer: 'L', errors: [{ ts: 2000, message: 'bad' }] }]);
    await Promise.all([p1, p2]);
    const batch = http.calls.filter((c) => c.url === EP.POINTS_DATA_BATCH);
    expect(batch).toHaveLength(1);
    expect(batch[0].body.layer).toBe('L');
    expect(batch[0].body.isAsync).toBe(false);
    expect(batch[0].body.points).toEqual([
      { uuid: 'a', values: [{ ts: new Date(1000).toISOString(), double: 1.5 }, { ts: new Date(2000).toISOString(), double: 2 }], errors: [] },
      { uuid: 'b', values: [], errors: [{ ts: new Date(2000).toISOString(), message: 'bad' }] },
    ]);
  });

  it('falls back to per-point AddPointsData with bounded concurrency when AddData is missing', async () => {
    let inflight = 0; let peak = 0;
    const http = mockHttp({
      [`POST ${EP.POINTS_DATA_BATCH}`]: () => { throw httpErr(404, 'Not Found'); },
      [`POST ${EP.POINT_DATA}`]: async (b) => {
        inflight++; peak = Math.max(peak, inflight);
        await new Promise((r) => setTimeout(r, 2));
        inflight--;
        if (b.uuid === 'bad') throw httpErr(500, 'boom');
        return {};
      },
    });
    const nf = nfMod.create({ http, log: nullLog, options: { writeConcurrency: 3 } });
    const items = Array.from({ length: 10 }, (_, i) => ({ uuid: i === 4 ? 'bad' : `u${i}`, layer: 'L', values: [{ ts: 1, value: i }] }));
    const r = await nf.points.writeData(items);
    expect(peak).toBeLessThanOrEqual(3);
    expect(r.errors).toEqual([{ uuid: 'bad', message: 'boom' }]);
    expect(http.calls.filter((c) => c.url === EP.POINT_DATA)).toHaveLength(10);
    expect(http.calls.find((c) => c.url === EP.POINT_DATA).body).toMatchObject({ layer: 'L', values: [{ double: expect.any(Number) }] });
    // the capability is remembered
    await nf.points.writeData([{ uuid: 'x', layer: 'L', values: [{ ts: 1, value: 1 }] }]);
    expect(http.calls.filter((c) => c.url === EP.POINTS_DATA_BATCH)).toHaveLength(1);
  });

  it('latest and markStale', async () => {
    const http = mockHttp({
      [`GET ${EP.POINTS_BY_ID}`]: () => ({ points: [{ uuid: 'a', splitAttrs: [], latestValue: { boolean: true, ts: '2026-01-01T00:00:00Z' } }] }),
      [`POST ${EP.POINTS_DATA_BATCH}`]: () => ({}),
    });
    const nf = nfMod.create({ http, log: nullLog });
    expect(await nf.points.latest(['a'])).toEqual({ a: { value: true, ts: Date.parse('2026-01-01T00:00:00Z'), quality: 1, status: { stale: false, fault: false, error: null, errorTs: null } } });
    await nf.points.markStale(['a'], 5000);
    const b = http.calls.find((c) => c.url === EP.POINTS_DATA_BATCH).body;
    expect(b.points[0].errors).toEqual([{ ts: new Date(5000).toISOString(), message: 'stale' }]);
  });
});

describe('nf adapter: commands', () => {
  it('starts with a duration, and adopts an existing name on AlreadyExists', async () => {
    let n = 0;
    const http = mockHttp({
      [`POST ${EP.COMMAND}`]: (b) => { if (n++ === 0) return { id: '12', expiresAt: '2026-01-01T00:05:00Z' }; throw httpErr(409, 'A command with that name is already running'); },
      [`GET ${EP.COMMAND_BY_ID(0)}`]: (_, cfg) => ({ command: { id: '12', name: cfg.params.name, expiresAt: '2026-01-01T00:05:00Z' } }),
    });
    const nf = nfMod.create({ http, log: nullLog });
    expect(await nf.commands.start({ name: 'mqtt:x', durationMs: 300000 })).toMatchObject({ id: '12', adopted: false });
    expect(http.calls[0].body).toEqual({ name: 'mqtt:x', duration: '300s' });
    expect(await nf.commands.start({ name: 'mqtt:x', durationMs: 300000 })).toMatchObject({ id: '12', adopted: true });
  });

  it('caps lifetimes at 24h and represents "none" as a 24h persistent command', async () => {
    const clock = createManualClock(Date.parse('2026-01-01T00:00:00Z'));
    const http = mockHttp({ [`POST ${EP.COMMAND}`]: () => ({ id: '1', expiresAt: '2026-01-02T00:00:00Z' }) });
    const nf = nfMod.create({ http, log: nullLog, clock });
    const r = await nf.commands.start({ name: 'p' });
    expect(r.persistent).toBe(true);
    expect(http.calls[0].body.duration).toBe('86400s');
    await nf.commands.start({ name: 'q', expiresAt: clock.now() + 48 * 3600000 });
    expect(http.calls[1].body.expiresAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('falls back to a list scan when get-by-name is unsupported', async () => {
    const http = mockHttp({
      [`GET ${EP.COMMAND_BY_ID(0)}`]: () => { throw httpErr(400, 'Must specify either ID or Name'); },
      [`GET ${EP.COMMAND}`]: () => ({ commands: [{ id: '3', name: 'other' }, { id: '4', name: 'mine', pendingWrites: [{ id: 'p', status: 'PENDING_WRITE_BACKOFF', attempts: 2, write: { point: { uuid: 'u' }, value: { real: 1 } } }] }] }),
    });
    const nf = nfMod.create({ http, log: nullLog });
    const c = await nf.commands.get({ name: 'mine' });
    expect(c).toMatchObject({ id: '4', name: 'mine', pendingWrites: [{ uuid: 'u', status: 'BACKOFF', attempts: 2, value: 1 }] });
  });

  it('reads the text of a nested pending-write error (NF 3.10 shape)', async () => {
    const generic = { '@type': 'type.googleapis.com/normalgw.hpl.v2.GenericError', message: 'rpc error: code = Internal desc = Error reading writeback value' };
    const http = mockHttp({
      [`GET ${EP.COMMAND_BY_ID(0)}`]: () => { throw httpErr(400, 'Must specify either ID or Name'); },
      [`GET ${EP.COMMAND}`]: () => ({ commands: [{ id: '4', name: 'mine', pendingWrites: [
        { id: 'p', status: 1, attempts: 1, error: { error: { ts: '2026-10-26T11:40:44Z', message: '', error: generic } }, write: { point: { uuid: 'u' }, value: { real: 1 } } },
        { id: 'q', status: 1, attempts: 1, error: { ts: '2026-10-26T11:40:44Z', message: 'device offline' }, write: { point: { uuid: 'v' }, value: { real: 2 } } },
      ] }] }),
    });
    const nf = nfMod.create({ http, log: nullLog });
    const c = await nf.commands.get({ name: 'mine' });
    expect(c.pendingWrites.map((p) => p.error)).toEqual([generic.message, 'device offline']);
  });

  it('writes with the WriteCommand shape and maps per-point errors', async () => {
    const http = mockHttp({ [`POST ${EP.COMMAND_WRITE}`]: () => ({ writes: [], errors: [{ point: { uuid: 'b' }, error: { message: 'Exclusivity violation' } }] }) });
    const nf = nfMod.create({ http, log: nullLog });
    const r = await nf.commands.write({ commandId: '7', writes: [{ uuid: 'a', layer: 'hpl:bacnet:1', value: 21.5, priority: 10 }, { uuid: 'b', value: null, priority: 10, cancelOnConflict: true }], cancelOnError: true });
    expect(http.calls[0].body).toEqual({
      commandId: '7', cancelOnConflict: false, cancelOnError: true,
      writes: [
        { point: { uuid: 'a', layer: 'hpl:bacnet:1' }, value: { double: 21.5 }, systemPriority: '10' },
        { point: { uuid: 'b', layer: '' }, value: { null: true }, systemPriority: '10', cancelOnConflict: true },
      ],
    });
    expect(r.errors).toEqual([{ uuid: 'b', message: 'Exclusivity violation' }]);
  });

  it('marks an expired command on write so callers can restart it', async () => {
    const http = mockHttp({ [`POST ${EP.COMMAND_WRITE}`]: () => { throw httpErr(400, 'writes require an active command'); } });
    const nf = nfMod.create({ http, log: nullLog });
    await expect(nf.commands.write({ commandId: '1', writes: [] })).rejects.toMatchObject({ inactiveCommand: true });
  });

  it('extend, clear (with null-write fallback) and cancel', async () => {
    const http = mockHttp({
      [`POST ${EP.COMMAND_BY_ID(5)}`]: () => ({}),
      [`POST ${EP.COMMAND_CLEAR}`]: () => { throw httpErr(501, 'unimplemented'); },
      [`POST ${EP.COMMAND_WRITE}`]: () => ({ errors: [] }),
      [`DELETE ${EP.COMMAND_BY_ID(5)}`]: () => ({}),
    });
    const clock = createManualClock(0);
    const nf = nfMod.create({ http, log: nullLog, clock });
    await nf.commands.extend('5', 60000);
    expect(http.calls[0].body).toEqual({ id: '5', newExpiration: new Date(60000).toISOString() });
    await nf.commands.clear('5', [{ uuid: 'a', priority: 10 }]);
    expect(http.calls[1].body).toEqual({ commandId: '5', clears: [{ point: { uuid: 'a', layer: '' }, systemPriority: '10' }] });
    expect(http.calls[2].url).toBe(EP.COMMAND_WRITE);
    expect(http.calls[2].body.writes[0].value).toEqual({ null: true });
    await nf.commands.cancel('5');
    expect(http.calls[3].method).toBe('DELETE');
  });
});

describe('nf adapter: streams', () => {
  function streamHttp(script) {
    const opened = [];
    const http = {
      calls: opened,
      get: async (url, cfg) => {
        const i = opened.length;
        opened.push({ url, params: { ...cfg.params }, cfg });
        const step = script[i] || script[script.length - 1];
        if (step.error) throw step.error;
        const s = new PassThrough();
        setImmediate(() => {
          for (const c of step.chunks || []) s.write(c);
          if (step.end) s.end();
        });
        return { status: 200, data: s };
      },
    };
    return http;
  }

  it('reads the envoy array framing, resumes from the last version after the 15 s cut, and handles 504 idle', async () => {
    const http = streamHttp([
      { chunks: ['[{\n "uuid": "a",\n "version": "10-0",\n "type": "VALUE",\n "value": {"real": 1, "ts": "2026-01-01T00:00:00Z"}\n}', '\n,{"uuid": "x", "version": "10-1", "type": "ADDED", "value": {}}\n,{"uuid":"b","version":"11-0","value":{"boolean":true}}'], end: true },
      { error: httpErr(504, 'upstream request timeout') },
      { chunks: ['[{"uuid":"a","version":"12-0","value":{"real":2}}'], end: false },
    ]);
    const clock = createManualClock(0);
    const nf = nfMod.create({ http, log: nullLog, clock });
    const got = [];
    const h = nf.points.observe({ uuids: ['a', 'b'] }, (u) => got.push(u));
    await settle();
    clock.advance(1); // immediate resume
    await settle();
    clock.advance(1); // after the 504
    await settle();
    expect(got.map((g) => [g.uuid, g.value])).toEqual([['a', 1], ['b', true], ['a', 2]]);
    expect(http.calls[0].cfg).toMatchObject({ responseType: 'stream', timeout: 0 });
    expect(http.calls[0].params).toMatchObject({ uuids: ['a', 'b'], wait: true });
    expect(http.calls[0].params.version).toBeUndefined();
    expect(http.calls[1].params.version).toBe('11-0');
    expect(http.calls[2].params.version).toBe('11-0');
    h.stop();
  });

  it('passes simple structured queries as dotted params, filters layers locally', async () => {
    const http = streamHttp([{ chunks: ['[{"uuid":"a","layer":"L1","version":"1","value":{"real":1}},{"uuid":"b","layer":"L2","version":"2","value":{"real":1}}'], end: false }]);
    const nf = nfMod.create({ http, log: nullLog });
    const h1 = nf.points.observe({ query: { field: { property: 'spike', text: 'true' } } }, () => {});
    await settle();
    expect(http.calls[0].params).toMatchObject({ 'structuredQuery.field.property': 'spike', 'structuredQuery.field.text': 'true' });
    h1.stop();
    const got = [];
    const h2 = nf.points.observe({ layer: 'L2' }, (u) => got.push(u.uuid));
    await settle();
    expect(http.calls[1].params.layer).toBeUndefined();
    expect(got).toEqual(['b']);
    h2.stop();
  });

  it('backs off after failures and stops cleanly', async () => {
    const http = streamHttp([{ error: httpErr(503, 'unavailable') }]);
    const clock = createManualClock(0);
    const nf = nfMod.create({ http, log: nullLog, clock });
    const h = nf.commands.observe({ layer: 'hpl:bacnet:1' }, () => {});
    await settle();
    expect(http.calls).toHaveLength(1);
    clock.advance(100);
    await settle();
    expect(http.calls).toHaveLength(1); // still backing off (>= 250 ms)
    clock.advance(1000);
    await settle();
    expect(http.calls.length).toBe(2);
    h.stop();
    clock.advance(60000);
    await settle();
    expect(http.calls.length).toBe(2);
  });

  it('normalizes command actions', async () => {
    const http = streamHttp([{ chunks: ['[{"ts":"2026-01-01T00:00:00Z","version":"5","commandId":"9","point":{"uuid":"u","layer":"hpl:bacnet:1"},"action":"WRITE","value":{"@type":"type.googleapis.com/normalgw.hpl.v1.WriteValue","normalized":{"real":21}},"attempt":1}'], end: false }]);
    const nf = nfMod.create({ http, log: nullLog });
    const got = [];
    const h = nf.commands.observe({ uuids: ['u'] }, (a) => got.push(a));
    await settle();
    expect(got[0]).toMatchObject({ type: 'WRITE', commandId: '9', uuid: 'u', layer: 'hpl:bacnet:1', value: 21, ts: Date.parse('2026-01-01T00:00:00Z') });
    h.stop();
  });
});

describe('nf adapter: files', () => {
  it('reads and writes under the app root and refuses escapes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-files-'));
    const nf = nfMod.create({ http: mockHttp({}), log: nullLog, options: { filesRoot: root } });
    await nf.files.write('/local/state/x.json', { a: 1 });
    expect(JSON.parse(await nf.files.read('local/state/x.json'))).toEqual({ a: 1 });
    expect(await nf.files.list('local/state')).toEqual(['x.json']);
    expect(await nf.files.read('nope')).toBe(null);
    await expect(nf.files.read('../../etc/passwd')).rejects.toThrow(/escapes/);
  });
});
