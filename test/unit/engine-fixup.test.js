// Engine / protocol behavior added in the fix-up rounds.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const { makeIntegration, def, behavior, flush, NOW, NS, createManualClock, nfFake, RecordingConnection, behaviorRegistry } = require('./engine-helpers');
const { runFixtures } = require('../../lib/engine/fixtures');
const cli = require('../../lib/engine/cli');
const { nameUuid } = require('../../lib/engine/uuid');
const { Engine } = require('../../lib/engine');
const YAML = require('yaml');

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const hostDef = (extra = {}) => def({
  host: Object.assign({
    identity: { layer: 'hpl:t', uuid: { namespace: NS, algorithm: 'md5' } },
    inbound: [{ name: 'data', topic: 'dev/{device}/data', kind: 'data', foreach: { path: '{{ msg.points }}', as: 'pt' }, point: { key: "{{ t.device & '/' & pt.name }}", name: '{{ pt.name }}', parent: '{{ t.device }}', attrs: { metric: '{{ pt.name }}' }, value: '{{ pt.v }}' } }],
    writes: { group: '{{ w.point.attrs.device }}', topic: 'dev/{{ group.key }}/cmd', payload: { name: '{{ writes[0].point.attrs.metric }}', value: '{{ writes[0].value }}' }, confirm: { mode: 'echo', timeout: '5s' } },
  }, extra),
}, { metadata: { id: 'hostfx', name: 'Host fixtures', version: '1.0.0' } });

describe('fixture runner', () => {
  const point = { uuid: nameUuid(NS, 'V1/sp', 'md5'), name: 'sp', attrs: { device: 'V1', metric: 'sp' } };

  it('driverWrites then inbound (the echo) confirm the write; no echo is a write error after the timeout', async () => {
    const d = hostDef();
    d.fixtures = [
      { name: 'echoed', role: 'host', driverWrites: [{ point, value: 21 }], inbound: { topic: 'dev/V1/data', payload: { points: [{ name: 'sp', v: 21 }] } }, expect: { publishes: [{ topic: 'dev/V1/cmd', payload: { name: 'sp', value: 21 } }], writeErrors: [] } },
      { name: 'unconfirmed', role: 'host', driverWrites: [{ point, value: 22 }], advance: '6s', expect: { publishes: [{ topic: 'dev/V1/cmd' }], writeErrors: [{ uuid: point.uuid }] } },
      { name: 'nothing-matched', role: 'host', inbound: { topic: 'other/x', payload: {} }, expect: { matched: [] } },
    ];
    const results = await runFixtures(d);
    for (const r of results) expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  });

  it('edge fixtures seed exported points with given.points so inbound writes resolve', async () => {
    const d = def({ edge: {
      behaviors: { writeback: {} },
      export: { device: '{{ p.device }}', name: '{{ p.name }}' },
      inbound: [{ name: 'w', topic: 'w/{device}/{name}', kind: 'write', write: { target: '{{ t.name }}', device: '{{ t.device }}', value: '{{ msg }}' } }],
    } });
    d.fixtures = [{ name: 'seeded', role: 'edge', given: { points: [{ uuid: U(5), name: 'sp', device: 'D', writable: true, value: 1 }] }, inbound: { topic: 'w/D/sp', payload: 7 }, expect: { writes: [{ uuid: U(5), value: 7 }], errors: [] } }];
    const [r] = await runFixtures(d);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  });

  it('a fixture waiting on something that never happens fails instead of hanging', async () => {
    const d = hostDef();
    d.fixtures = [{ name: 'hang', role: 'host', inbound: { topic: 'dev/V1/data', payload: { points: [] } }, expect: {} }];
    const slow = behavior(() => ({ beforeInbound: () => new Promise(() => {}) }));
    d.roles.host.behaviors = { slow: {} };
    const [r] = await runFixtures(d, { behaviors: behaviorRegistry({ slow }), timeoutMs: 200 });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/did not finish/);
  });

  it('CLI fixtures on a directory resolves extends between its files', async () => {
    const dir = tmp('nfmb-fxdir-');
    const base = hostDef();
    base.metadata.id = 'fxbase';
    base.fixtures = [{ name: 'base-nomatch', role: 'host', inbound: { topic: 'zzz', payload: {} }, expect: { matched: [] } }];
    fs.writeFileSync(path.join(dir, 'base.yaml'), YAML.stringify(base));
    fs.writeFileSync(path.join(dir, 'child.yaml'), YAML.stringify({ apiVersion: 'nf.mqtt/v1', kind: 'ProtocolDefinition', metadata: { id: 'fxchild', name: 'c', version: '1.0.0' }, extends: 'fxbase' }));
    let out = '';
    const io = { log: (s) => { out += s; }, err: (s) => { out += s; } };
    expect(await cli.fixtures([dir], io)).toBe(0);
    expect(out).toMatch(/ok {4}fxbase \/ base-nomatch/);
    expect(out).toMatch(/ok {4}fxchild \/ base-nomatch/);
    expect(out).toMatch(/2\/2 fixtures passed/);
  });
});

describe('router and compile', () => {
  it('membership accepts an expression; write lifetime/expiresAt alias; write.point by uuid', async () => {
    const d = hostDef();
    d.roles.host.inbound[0].point.membership = "{{ msg.full ? 'replace' : 'merge' }}";
    const { nf, conn } = await makeIntegration(d, { role: 'host' });
    conn.deliver('dev/D/data', { full: true, points: [{ name: 'a', v: 1 }, { name: 'b', v: 2 }] });
    await flush();
    conn.deliver('dev/D/data', { full: false, points: [{ name: 'a', v: 1 }] });
    await flush();
    expect(nf.calls.markStale || []).toHaveLength(0);
    conn.deliver('dev/D/data', { full: true, points: [{ name: 'a', v: 1 }] });
    await flush();
    expect(nf.calls.markStale.flatMap((c) => c.uuids)).toEqual([nameUuid(NS, 'D/b', 'md5')]);

    const e = def({ edge: { export: { device: '{{ p.attrs.dev }}', name: '{{ p.name }}' }, inbound: [
      { name: 'a', topic: 'a/{device}/{name}', kind: 'write', write: { target: '{{ t.name }}', device: '{{ t.device }}', value: '{{ msg.v }}', expiresAt: '{{ msg.exp }}' } },
      { name: 'b', topic: 'b/{uuid}', kind: 'write', write: { point: '{{ t.uuid }}', value: '{{ msg.v }}', lifetime: '30m' } },
    ] } });
    const clock = createManualClock(NOW);
    const nf2 = nfFake.create({ clock });
    nf2.addPoint({ uuid: U(1), name: 'sp', layer: 'model', attrs: { dev: 'D' }, writable: true });
    const { integ } = await makeIntegration(e, { role: 'edge', select: { layer: 'model' } }, { clock, nf: nf2 });
    let r = await integ.router.handle('a/D/sp', Buffer.from('{"v":3,"exp":"2026-10-09T00:00:00Z"}'), {}, { dryRun: true });
    expect(r.writes[0]).toMatchObject({ uuid: U(1), value: 3, lifetime: '2026-10-09T00:00:00Z' });
    r = await integ.router.handle(`b/${U(1)}`, Buffer.from('{"v":4}'), {}, { dryRun: true });
    expect(r.writes[0]).toMatchObject({ uuid: U(1), value: 4, lifetime: '30m', target: 'sp' });
  });

  it('codec options and behavior options take {{ params }} templates', async () => {
    let seen;
    const probe = { name: 'probe', create: (o) => { seen = o; return {}; } };
    const d = def({ edge: { behaviors: { probe: { every: '{{ params.rate }}', label: '{{ integration.id & "-x" }}', later: '{{ device }}', nested: { n: '{{ params.n * 2 }}' } } }, export: { device: '{{ p.name }}', name: '{{ p.name }}' }, outbound: [] } },
      { parameters: [{ name: 'rate', type: 'duration', default: '30s' }, { name: 'n', type: 'integer', default: 2 }, { name: 'enc', type: 'string', default: 'hex' }], codecs: { t: { type: 'text', encoding: '{{ params.enc }}' } } });
    const { integ } = await makeIntegration(d, { role: 'edge' }, { behaviors: { probe } });
    expect(seen).toEqual({ every: '30000ms', label: 'it-x', later: '{{ device }}', nested: { n: 4 } });
    expect([...integ.compiled.codecs.get('t').encode('ab', {})]).toEqual([0xab]);
  });

  it('api.template compiles with the definition macros', async () => {
    let api;
    const probe = { name: 'probe', create: (o, a) => { api = a; return {}; } };
    const d = def({ edge: { behaviors: { probe: {} }, export: { device: '{{ p.name }}', name: '{{ p.name }}' }, outbound: [] } }, { functions: { twice: { params: ['x'], body: 'x * 2' } } });
    await makeIntegration(d, { role: 'edge' }, { behaviors: { probe } });
    expect(await api.template.compileValue('{{ $twice(21) }}').evaluate({})).toBe(42);
  });

  it('publishRaw runs validation rules when asked (warn publishes, drop withholds)', async () => {
    const d = def({ edge: { export: { device: '{{ p.name }}', name: '{{ p.name }}' }, outbound: [] } }, { validation: [{ rule: 'numeric', path: '$.v', routes: ['doc'] }] });
    let r = await makeIntegration(d, { role: 'edge', validate: 'drop' });
    let res = await r.integ.api.publishRaw({ topic: 'x', payload: { v: 'no' }, codec: 'j', validate: 'doc' });
    expect(res.published).toBe(false);
    expect(r.conn.published).toHaveLength(0);
    res = await r.integ.api.publishRaw({ topic: 'x', payload: { v: 'no' }, codec: 'j' });
    expect(res.published).toBe(true);
    r = await makeIntegration(d, { role: 'edge', validate: 'warn' });
    res = await r.integ.api.publishRaw({ topic: 'x', payload: { v: 'no' }, codec: 'j', validate: true });
    expect(res).toMatchObject({ published: true, issues: [{ rule: 'numeric' }] });
  });
});

describe('exporter', () => {
  it('p.map.name is exposed but does not override export.name', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    nf.addPoint({ uuid: U(1), name: 'SAT', layer: 'model', attrs: { device_id: 'D', class: 'sat' } });
    const d = def({ edge: { export: { device: '{{ p.attrs.device_id }}', name: '{{ $lowercase(p.name) }}' }, outbound: [{ name: 'v', topic: 'v', payload: '{{ points[0].externalName & "|" & points[0].map.name }}', codec: 'j' }] } });
    const { integ } = await makeIntegration(d, { role: 'edge', select: { layer: 'model' }, mapping: { pointTemplates: [{ match: { class: 'sat' }, name: 'supply_air' }] } }, { clock, nf });
    const out = await integ.api.publish('v', {});
    expect(out[0].payload).toBe('sat|supply_air');
  });

  it('reselect picks up points created after start', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    nf.addPoint({ uuid: U(1), name: 'a', layer: 'model', attrs: { device_id: 'D' }, value: 1 });
    const d = def({ edge: { export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' }, outbound: [{ name: 'v', trigger: ['cov'], topic: 'v/{{ group.device }}', payload: '{{ points.externalName }}', codec: 'j' }] } });
    const { integ, conn } = await makeIntegration(d, { role: 'edge', select: { layer: 'model', query: {} }, reselectIntervalMs: 60000 }, { clock, nf });
    conn.published.length = 0;
    nf.addPoint({ uuid: U(2), name: 'b', layer: 'model', attrs: { device_id: 'D' }, value: 2 });
    clock.advance(60000);
    await flush(10);
    clock.advance(1);
    await flush(10);
    expect(integ.exporter.views.has(U(2))).toBe(true);
    expect(conn.published.map((p) => JSON.parse(p.payload.toString()))).toContainEqual('b');
  });

  it('markPublished suppresses the next cov repeat', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    nf.addPoint({ uuid: U(1), name: 'a', layer: 'model', attrs: { device_id: 'D' }, value: 1 });
    const d = def({ edge: { export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' }, outbound: [{ name: 'v', trigger: ['cov'], topic: 'v', payload: '{{ points.value }}', codec: 'j' }] } });
    const { integ } = await makeIntegration(d, { role: 'edge', select: { layer: 'model', query: {} } }, { clock, nf });
    integ.api.markPublished('v', [{ uuid: U(1), value: 5 }]);
    const [m] = await integ.exporter.render(integ.exporter.route('v'), { group: { key: 'D' }, points: [Object.assign({}, integ.exporter.views.get(U(1)), { value: 5 })] }, { dryRun: true });
    expect(m).toBeTruthy();
    const view = integ.exporter.lastPublished.get('v').get(U(1));
    expect(view).toBe(5);
  });
});

describe('engine Will handling', () => {
  const engines = [];
  afterEach(async () => { while (engines.length) await engines.pop().stop(); });

  it('integrations that set a Will on one profile get their own connections; a joiner reconnects to apply its Will', async () => {
    const root = tmp('nfmb-will-');
    const w = (rel, o) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), JSON.stringify(o)); };
    w('local/connections/c1.json', { id: 'c1', provider: 'generic', host: 'h', clientId: 'nf' });
    const willer = { name: 'willer', setsWill: true, create: (o, api) => ({ willMessage: () => ({ topic: `will/${api.integration.id}`, payload: Buffer.from('x') }) }) };
    const plain = def({ edge: { export: { device: '{{ p.name }}', name: '{{ p.name }}' }, outbound: [] } });
    const withWill = def({ edge: { behaviors: { willer: {} }, export: { device: '{{ p.name }}', name: '{{ p.name }}' }, outbound: [] } });
    for (const id of ['a', 'b']) w(`local/integrations/${id}.json`, { id, role: 'edge', protocol: 'will', connection: 'c1' });
    w('local/integrations/p.json', { id: 'p', role: 'edge', protocol: 'plain', connection: 'c1' });
    const made = [];
    const engine = new Engine({
      nf: nfFake.create(), root, port: 0, serve: false,
      registry: { load: async () => {}, get: (id) => ({ definition: id === 'will' ? withWill : plain }) },
      deps: { behaviors: behaviorRegistry({ willer }) },
      createConnection: async (profile) => { const conn = new RecordingConnection({ connected: false }); made.push({ profile, conn }); return { conn, resolved: {} }; },
    });
    engines.push(engine);
    await engine.start();
    await flush();
    expect(made.map((m) => m.profile.clientId).sort()).toEqual(['nf', 'nf-a', 'nf-b']);
    expect(made.find((m) => m.profile.clientId === 'nf-a').conn.will.topic).toBe('will/a');
    expect(engine.status().configErrors.some((e) => /separate connections/.test(e.message))).toBe(true);
  });

  it('a Will-setting integration joining a live connection reconnects it once', async () => {
    const willer = behavior(() => ({ willMessage: () => ({ topic: 'will/x', payload: Buffer.from('w') }) }));
    const conn = new RecordingConnection({ connected: true });
    let reconnects = 0;
    const orig = conn.reconnect.bind(conn);
    conn.reconnect = async () => { reconnects++; return orig(); };
    const d = def({ edge: { behaviors: { willer: {} }, export: { device: '{{ p.name }}', name: '{{ p.name }}' }, outbound: [] } });
    const { integ } = await makeIntegration(d, { role: 'edge' }, { conn, behaviors: { willer } });
    expect(reconnects).toBe(1);
    expect(conn.will.topic).toBe('will/x');
    expect(integ.connected).toBe(true);
  });
});

describe('protocol registry', () => {
  it('loads examples, survives bad files, reports unknown behaviors, and get() skips invalid versions', () => {
    const { ProtocolRegistry } = require('../../lib/protocol');
    const dir = tmp('nfmb-reg-');
    const good = { apiVersion: 'nf.mqtt/v1', kind: 'ProtocolDefinition', metadata: { id: 'vv', name: 'v', version: '1.0.0' }, codecs: { j: { type: 'json' } }, roles: { edge: { export: {}, outbound: [{ name: 'o', trigger: ['interval'], topic: 't', payload: 1 }] } } };
    fs.writeFileSync(path.join(dir, 'v1.yaml'), YAML.stringify(good));
    fs.writeFileSync(path.join(dir, 'v2.yaml'), YAML.stringify(Object.assign({}, good, { metadata: { id: 'vv', name: 'v', version: '2.0.0' }, roles: { edge: { behaviors: { nosuch: {} } } } })));
    fs.writeFileSync(path.join(dir, 'broken.yaml'), 'a: [1,\n');
    const reg = new ProtocolRegistry({ dirs: [path.resolve('protocols'), dir], behaviors: require('../../lib/behaviors') }).loadSync();
    const list = reg.list();
    expect(list.find((e) => e.id === 'minimal')).toMatchObject({ source: 'example', valid: true });
    expect(list.find((e) => e.id === 'vv' && e.version === '1.0.0'), JSON.stringify(list.filter((e) => e.id === 'vv'))).toMatchObject({ valid: true });
    const v2 = list.find((e) => e.id === 'vv' && e.version === '2.0.0');
    expect(v2.valid).toBe(false);
    expect(v2.errors[0]).toMatchObject({ path: 'roles.edge.behaviors.nosuch', message: expect.stringMatching(/unknown behavior/) });
    expect(reg.get('vv').version).toBe('1.0.0');
    expect(() => reg.get('vv', '2.0.0')).toThrow(/invalid/);
    expect(list.some((e) => /broken/.test(e.path) && !e.valid)).toBe(true);
  });
});

describe('writeback.release', () => {
  it('releases held writes without disabling writeback', async () => {
    const clock = createManualClock(NOW);
    const nf = nfFake.create({ clock });
    nf.addPoint({ uuid: U(1), name: 'sp', layer: 'model', attrs: { device_id: 'D' }, value: 20, writable: true });
    const d = def({ edge: { behaviors: { writeback: {} }, export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' }, inbound: [{ name: 'w', topic: 'w/{device}/{name}', kind: 'write', write: { target: '{{ t.name }}', device: '{{ t.device }}', value: '{{ msg }}' } }] } });
    const { integ, conn } = await makeIntegration(d, { role: 'edge', select: { layer: 'model' } }, { clock, nf });
    conn.deliver('w/D/sp', '25');
    await flush(20);
    expect(nf.getPoint(U(1)).value).toBe(25);
    integ.api.emit('writeback.release', { reason: 'test' });
    await flush(20);
    expect(nf.getPoint(U(1)).value).toBe(20);
    conn.deliver('w/D/sp', '26');
    await flush(20);
    expect(nf.getPoint(U(1)).value).toBe(26);
  });
});
