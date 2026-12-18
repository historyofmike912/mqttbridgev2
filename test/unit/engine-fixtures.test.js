import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { runFixtures, subsetMatch } = require('../../lib/engine/fixtures');
const cli = require('../../lib/engine/cli');
const { def, NS } = require('./engine-helpers');

const proto = () => def({
  edge: {
    export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}' },
    outbound: [{
      name: 'pointset', trigger: ['interval'], topic: '/r/{{ params.registry_id }}/d/{{ group.device }}/events/pointset',
      payload: { version: '1.5.2', timestamp: '{{ $ts(now) }}', points: { $eachMap: '{{ points }}', $as: 'p', $key: '{{ p.externalName }}', $value: { present_value: '{{ p.value }}' } } },
      paging: { maxItems: 2 },
    }],
  },
  host: {
    identity: { layer: 'hpl:t', uuid: { namespace: NS, algorithm: 'md5' } },
    inbound: [
      { name: 'data', topic: '/r/{reg}/d/{device}/events/pointset', kind: 'data', foreach: { path: '{{ msg.points }}', as: ['k', 'pv'] }, point: { key: "{{ t.device & '/' & k }}", name: '{{ k }}', value: '{{ pv.present_value }}' } },
      { name: 'cmd', topic: '/r/{reg}/d/{device}/commands', kind: 'command', event: { name: 'rebirth', data: '{{ t.device }}' } },
    ],
    writes: { topic: '/r/x/d/{{ writes[0].point.attrs.device }}/config', payload: { points: { $eachMap: '{{ writes }}', $as: 'w', $key: '{{ w.point.name }}', $value: { set_value: '{{ w.value }}' } } } },
  },
}, {
  parameters: [{ name: 'registry_id', type: 'string', default: 'ZZ' }],
  validation: [{ rule: 'numeric', path: '$.points.*.present_value', routes: ['pointset'] }],
  fixtures: [
    {
      name: 'render', role: 'edge', route: 'pointset', params: { registry_id: 'ZZ-TEST' },
      context: { group: { device: 'AHU-1' }, now: 1728400000000, points: [{ externalName: 'sat', value: 13.4 }] },
      expect: { topic: '/r/ZZ-TEST/d/AHU-1/events/pointset', payload: { version: '1.5.2', points: { sat: { present_value: 13.4 } } }, valid: true },
    },
    {
      name: 'paged', role: 'edge', route: 'pointset',
      context: { group: { device: 'D' }, points: [{ externalName: 'a', value: 1 }, { externalName: 'b', value: 2 }, { externalName: 'c', value: 3 }] },
      expect: { count: 2, messages: [{ payload: { points: { a: {}, b: {} } } }, { payload: { points: { c: { present_value: 3 } } } }] },
    },
    {
      name: 'ingest', role: 'host', route: 'data',
      inbound: { topic: '/r/R/d/AHU-1/events/pointset', payload: { points: { sat: { present_value: 13.4 }, rat: { present_value: 20 } } } },
      expect: { points: [{ key: 'AHU-1/rat', value: 20 }, { key: 'AHU-1/sat', value: 13.4 }], writes: [], errors: [] },
    },
    {
      name: 'command-event', role: 'host',
      inbound: { topic: '/r/R/d/N/commands', payload: {} },
      expect: { events: [{ name: 'rebirth', data: 'N' }] },
    },
    {
      name: 'host-write', role: 'host',
      driverWrites: [{ point: { uuid: '55555555-5555-4555-8555-555555555555', name: 'sp', attrs: { device: 'V1' } }, value: 21 }],
      expect: { publishes: [{ topic: '/r/x/d/V1/config', payload: { points: { sp: { set_value: 21 } } } }] },
    },
    {
      name: 'invalid-render', role: 'edge', route: 'pointset',
      context: { group: { device: 'D' }, points: [{ externalName: 'a', value: 'x' }] },
      expect: { valid: false },
    },
  ],
});

describe('engine fixtures', () => {
  it('runs inbound, outbound, paged, event and host-write fixtures', async () => {
    const results = await runFixtures(proto());
    for (const r of results) expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    expect(results.map((r) => r.name)).toEqual(['render', 'paged', 'ingest', 'command-event', 'host-write', 'invalid-render']);
    expect(results[0]).toMatchObject({ role: 'edge', route: 'pointset' });
  });

  it('reports diffs and unexpected errors', async () => {
    const d = proto();
    d.fixtures = [
      { name: 'wrong', role: 'edge', route: 'pointset', context: { group: { device: 'D' }, points: [{ externalName: 'a', value: 1 }] }, expect: { topic: '/r/ZZ/d/OTHER/events/pointset', payload: { points: { a: { present_value: 2 } } } } },
      { name: 'nomatch', role: 'host', inbound: { topic: 'nothing/here', payload: {} }, expect: {} },
      { name: 'none-expected', role: 'host', route: 'data', inbound: { topic: '/r/R/d/D/events/pointset', payload: { points: { a: { present_value: 1 } } } }, expect: { points: [] } },
    ];
    const [wrong, nomatch, none] = await runFixtures(d);
    expect(wrong.ok).toBe(false);
    expect(wrong.diff.join('\n')).toMatch(/topic: expected "\/r\/ZZ\/d\/OTHER/);
    expect(wrong.diff.join('\n')).toMatch(/present_value: expected 2, got 1/);
    expect(nomatch).toMatchObject({ ok: false, errors: [expect.stringMatching(/no inbound route match/)] });
    expect(none.diff).toEqual(['points: expected none, got 1']);
  });

  it('says why an inbound fixture matched nothing, even with several codecs', async () => {
    const d = proto();
    d.codecs = { j: { type: 'json' }, t: { type: 'text' } };
    for (const r of [...d.roles.host.inbound, ...d.roles.edge.outbound, d.roles.host.writes]) r.codec = 'j';
    d.roles.host.inbound[1].when = "{{ t.device = 'ONLY' }}";
    d.fixtures = [
      // no route name and no pattern fits: this used to fail inside the codec lookup
      { name: 'nomatch', role: 'host', inbound: { topic: 'nothing/here', payload: {} }, expect: {} },
      { name: 'rejected', role: 'host', route: 'cmd', inbound: { topic: '/r/R/d/OTHER/commands', payload: {} }, expect: {} },
    ];
    const [nomatch, rejected] = await runFixtures(d);
    expect(nomatch.errors.join('\n')).not.toMatch(/codec/);
    expect(nomatch.errors).toEqual([expect.stringMatching(/^no inbound route matches nothing\/here; routes: data: \/r\/\{reg\}\/d\/\{device\}\/events\/pointset; cmd: /)]);
    expect(rejected.errors).toEqual([expect.stringMatching(/^no inbound route accepted \/r\/R\/d\/OTHER\/commands: a topic pattern matched, but `when`/)]);
  });

  it('applies given state to the store', async () => {
    const d = proto();
    d.roles.host.inbound[0].point.name = "{{ $string(captured.prefix) & k }}";
    d.fixtures = [{ name: 'given', role: 'host', route: 'data', given: { captured: { 'D': { prefix: 'P-' } } }, inbound: { topic: '/r/R/d/D/events/pointset', payload: { points: { a: { present_value: 1 } } } }, expect: { points: [{ name: 'P-a' }] } }];
    const [r] = await runFixtures(d);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  });

  it('subsetMatch: tolerance, exact mode and arrays', () => {
    const d = [];
    expect(subsetMatch({ a: 1, b: [{ x: 1 }] }, { a: 1 + 1e-12, b: [{ x: 1, y: 2 }], c: 3 }, '$', d, false)).toBe(true);
    expect(subsetMatch({ a: 1 }, { a: 1, c: 3 }, '$', d, true)).toBe(false);
    expect(subsetMatch([{ k: 'b' }, { k: 'a' }], [{ k: 'a' }, { k: 'b' }], '$', [], false)).toBe(true);
    expect(subsetMatch({ v: null }, {}, '$', [], false)).toBe(true);
  });

  it('cli render and fixtures', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const YAML = require('yaml');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfmb-cli-'));
    const d = proto();
    d.metadata.id = 'clitest';
    // driverWrites is an engine extension the schema doesn't know yet (contract request).
    d.fixtures = d.fixtures.filter((f) => !f.driverWrites);
    const file = path.join(dir, 'clitest.yaml');
    fs.writeFileSync(file, YAML.stringify(d));
    const ctx = path.join(dir, 'ctx.json');
    fs.writeFileSync(ctx, JSON.stringify({ group: { device: 'AHU-1' }, points: [{ externalName: 'sat', value: 1 }], now: 1728400000000 }));
    let outText = '';
    const out = { log: (s) => { outText += s; }, err: (s) => { outText += s; } };
    expect(await cli.render([file, '--route', 'pointset', '--context', ctx, '--params', '{"registry_id":"Q"}'], out)).toBe(0);
    const res = JSON.parse(outText);
    expect(res.messages[0]).toMatchObject({ topic: '/r/Q/d/AHU-1/events/pointset', payload: { points: { sat: { present_value: 1 } } }, valid: true });
    outText = '';
    const msg = path.join(dir, 'msg.json');
    fs.writeFileSync(msg, JSON.stringify({ topic: '/r/R/d/D/events/pointset', payload: { points: { a: { present_value: 5 } } } }));
    expect(await cli.render([file, '--inbound', msg], out)).toBe(0);
    expect(JSON.parse(outText).points[0]).toMatchObject({ key: 'D/a', value: 5 });
    outText = '';
    expect(await cli.fixtures([file], out)).toBe(0);
    expect(outText).toMatch(/ok {4}clitest \/ command-event/);
  });
});
