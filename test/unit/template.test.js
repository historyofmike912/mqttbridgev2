'use strict';

import { describe, it, expect } from 'vitest';
const { compileValue, compileTemplate, render, registerFunctions, DELETE, isDelete, parseInterpolation } = require('../../lib/template');

const ctx = {
  params: { registry_id: 'ZZ', prefix: 'site/{registry}/{device}', x: 5, flag: true, list: ['a', 'b'] },
  integration: { id: 'int1', name: 'Int 1', role: 'edge' },
  conn: { id: 'c1', clientId: 'cid', provider: 'generic' },
  now: 1728400000000,
  session: { started: 1728300000000, epoch: 2 },
};

async function expectTemplateError(fn, fields) {
  let err;
  try { await fn(); } catch (e) { err = e; }
  expect(err, 'expected an error').toBeDefined();
  expect(err.code).toBe('E_TEMPLATE');
  if (fields) expect(err).toMatchObject(fields);
  return err;
}

describe('§5.1 interpolation', () => {
  it('a single expression keeps its type', async () => {
    expect(await compileValue('{{ params.x }}').evaluate(ctx)).toBe(5);
    expect(await compileValue('  {{ params.x + 0.5 }}  ').evaluate(ctx)).toBe(5.5);
    expect(await compileValue('{{ params.flag }}').evaluate(ctx)).toBe(true);
    expect(await compileValue('{{ params.list }}').evaluate(ctx)).toEqual(['a', 'b']);
    expect(await compileValue('{{ params }}').evaluate(ctx)).toEqual(ctx.params);
    expect(await compileValue('{{ "13.2" }}').evaluate(ctx)).toBe('13.2');
  });

  it('binds context as input document and as variables', async () => {
    expect(await compileValue('{{ params.registry_id }}').evaluate(ctx)).toBe('ZZ');
    expect(await compileValue('{{ $params.registry_id }}').evaluate(ctx)).toBe('ZZ');
    expect(await compileValue('{{ $integration.id & "/" & conn.clientId }}').evaluate(ctx)).toBe('int1/cid');
    expect(await compileValue('{{ $now - session.started }}').evaluate(ctx)).toBe(100000000);
  });

  it('mixed strings stringify each result', async () => {
    expect(await compileValue('x={{ params.x }} f={{ params.flag }}').evaluate(ctx)).toBe('x=5 f=true');
    expect(await compileValue('n={{ null }} u={{ nope }}!').evaluate(ctx)).toBe('n= u=!');
    expect(await compileValue('o={{ {"a": 1} }} l={{ params.list }}').evaluate(ctx)).toBe('o={"a":1} l=["a","b"]');
    expect(await compileValue('{{ params.x }}{{ params.x }}').evaluate(ctx)).toBe('55');
  });

  it('literals and non-strings are constants', async () => {
    const c = compileValue('plain text');
    expect(c.constant).toBe(true);
    expect(await c.evaluate(ctx)).toBe('plain text');
    expect(await compileValue(42).evaluate(ctx)).toBe(42);
    expect(await compileValue(null).evaluate(ctx)).toBe(null);
    expect(compileValue('{{ a }}').constant).toBe(false);
    expect(compileValue('{{ a }} {{ b.c }}').expressions).toEqual(['a', 'b.c']);
  });

  it('undefined vs null', async () => {
    expect(await compileValue('{{ nope.deeper }}').evaluate(ctx)).toBeUndefined();
    expect(await compileValue('{{ null }}').evaluate(ctx)).toBeNull();
  });

  it('expressions containing braces and quotes', async () => {
    expect(await compileValue('{{ {"a": {"b": 1}} }}').evaluate(ctx)).toEqual({ a: { b: 1 } });
    expect(await compileValue('{{ {"a":1}}}').evaluate(ctx)).toEqual({ a: 1 });
    expect(await compileValue('{{ "}}" & "x" }}').evaluate(ctx)).toBe('}}x');
    expect(await compileValue('{{ "it\\"s" }}').evaluate(ctx)).toBe('it"s');
    expect(await compileValue('{{ /* }} */ 1 }}').evaluate(ctx)).toBe(1);
  });

  it('parseInterpolation reports single vs mixed', () => {
    expect(parseInterpolation(' {{ a }} ', '').single).toBe(true);
    expect(parseInterpolation('x{{ a }}', '').single).toBe(false);
    expect(parseInterpolation('{{ a }}{{ b }}', '').single).toBe(false);
  });

  it('requireExpression rejects raw JSONata and mixed strings', async () => {
    await expectTemplateError(() => compileValue('t.node != "x"', { requireExpression: true, path: 'roles.host.inbound[0].when' }),
      { path: 'roles.host.inbound[0].when' });
    await expectTemplateError(() => compileValue('a {{ b }}', { requireExpression: true }));
    expect(await compileValue('{{ params.flag }}', { requireExpression: true }).evaluate(ctx)).toBe(true);
  });

  it('does not interpret directives', async () => {
    expect(await compileValue('$omit').evaluate(ctx)).toBe('$omit');
  });
});

describe('§5.2 payload templates', () => {
  it('renders nested objects and arrays, omitting undefined keys', async () => {
    const out = await render({
      a: '{{ params.x }}', b: { c: '{{ missing }}', d: [1, '{{ params.flag }}', '{{ missing }}'] }, e: '{{ null }}', f: false, g: 0,
    }, ctx);
    expect(out).toEqual({ a: 5, b: { d: [1, true] }, e: null, f: false, g: 0 });
    expect('c' in out.b).toBe(false);
  });

  it('$omit literal and expression result remove keys and elements', async () => {
    const out = await render({
      a: '$omit', b: "{{ params.flag ? '$omit' : 1 }}", c: ['$omit', 1, "{{ '$omit' }}"], d: 'keep',
    }, ctx);
    expect(out).toEqual({ c: [1], d: 'keep' });
    expect(await render('$omit', ctx)).toBeUndefined();
  });

  it('$delete is DELETE only in patch mode', async () => {
    const tpl = { pointset: { points: { sp: { set_value: '$delete' }, x: { set_value: "{{ '$delete' }}" } } } };
    const patch = await compileTemplate(tpl, { patch: true }).evaluate(ctx);
    expect(patch.pointset.points.sp.set_value).toBe(DELETE);
    expect(isDelete(patch.pointset.points.x.set_value)).toBe(true);
    const normal = await compileTemplate(tpl).evaluate(ctx);
    expect(normal).toEqual({ pointset: { points: { sp: {}, x: {} } } });
  });

  it('$each expands array elements with $as and $index', async () => {
    const c = { ...ctx, points: [{ n: 'a', v: 1 }, { n: 'b', v: 2 }, { n: 'c', v: 3 }] };
    expect(await render([{ $each: '{{ points }}', $as: 'p', name: '{{ p.n }}', i: '{{ $index }}', j: '{{ index }}' }], c))
      .toEqual([{ name: 'a', i: 0, j: 0 }, { name: 'b', i: 1, j: 1 }, { name: 'c', i: 2, j: 2 }]);
    // default name is `item`, and both $item and item work
    expect(await render([{ $each: '{{ points }}', a: '{{ item.n }}', b: '{{ $item.v }}' }], c))
      .toEqual([{ a: 'a', b: 1 }, { a: 'b', b: 2 }, { a: 'c', b: 3 }]);
  });

  it('$each with $value produces non-object elements and mixes with static elements', async () => {
    const c = { ...ctx, points: [{ v: 1 }, { v: 2 }] };
    expect(await render(['first', { $each: '{{ points }}', $as: 'p', $value: '{{ p.v * 10 }}' }, 'last'], c))
      .toEqual(['first', 10, 20, 'last']);
  });

  it('$each over a single value, undefined, and a one-element array', async () => {
    expect(await render([{ $each: '{{ params.x }}', $value: '{{ item }}' }], ctx)).toEqual([5]);
    expect(await render([{ $each: '{{ nope }}', $value: '{{ item }}' }], ctx)).toEqual([]);
    expect(await render([{ $each: '{{ one }}', $value: '{{ item.k }}' }], { one: [{ k: 'x' }] })).toEqual(['x']);
  });

  it('$each with $if filters per element', async () => {
    const c = { points: [{ v: 1 }, { v: null }, { v: 3 }] };
    expect(await render([{ $each: '{{ points }}', $as: 'p', $if: '{{ p.v != null }}', value: '{{ p.v }}' }], c))
      .toEqual([{ value: 1 }, { value: 3 }]);
  });

  it('$each elements that render undefined are dropped', async () => {
    const c = { points: [{ v: 1 }, {}, { v: 3 }] };
    expect(await render([{ $each: '{{ points }}', $value: '{{ item.v }}' }], c)).toEqual([1, 3]);
  });

  it('nested $each binds inner and outer names', async () => {
    const c = { devices: [{ id: 'd1', pts: ['a', 'b'] }, { id: 'd2', pts: ['c'] }] };
    const out = await render([{
      $each: '{{ devices }}', $as: 'd', id: '{{ d.id }}',
      points: [{ $each: '{{ d.pts }}', $as: 'p', $value: '{{ d.id & ":" & p & ":" & $index }}' }],
    }], c);
    expect(out).toEqual([{ id: 'd1', points: ['d1:a:0', 'd1:b:1'] }, { id: 'd2', points: ['d2:c:0'] }]);
  });

  it('$eachMap over an array with $key and $value', async () => {
    const c = { points: [{ name: 'sat', value: 13.2 }, { name: 'rh', value: 40 }] };
    expect(await render({ points: { $eachMap: '{{ points }}', $as: 'p', $key: '{{ p.name }}', $value: { present_value: '{{ p.value }}' } } }, c))
      .toEqual({ points: { sat: { present_value: 13.2 }, rh: { present_value: 40 } } });
  });

  it('$eachMap over an object binds {key, value}', async () => {
    const c = { m: { a: 1, b: 2 } };
    expect(await render({ $eachMap: '{{ m }}', $as: 'e', $value: '{{ e.value * 2 }}' }, c)).toEqual({ a: 2, b: 4 });
    expect(await render({ $eachMap: '{{ m }}', $as: 'e', $key: '{{ $uppercase(e.key) }}', $value: '{{ e.value }}' }, c)).toEqual({ A: 1, B: 2 });
  });

  it('$eachMap without $value uses the rest of the object; skips undefined keys and values', async () => {
    const c = { points: [{ name: 'a', v: 1 }, { v: 2 }, { name: 'c' }] };
    expect(await render({ $eachMap: '{{ points }}', $as: 'p', $key: '{{ p.name }}', v: '{{ p.v }}' }, c))
      .toEqual({ a: { v: 1 }, c: {} });
    expect(await render({ $eachMap: '{{ points }}', $as: 'p', $key: '{{ p.name }}', $value: '{{ p.v }}' }, c))
      .toEqual({ a: 1 });
  });

  it('$eachMap with $if, $index and empty input', async () => {
    const c = { points: [{ name: 'a', v: 1 }, { name: 'b', v: null }] };
    expect(await render({ $eachMap: '{{ points }}', $as: 'p', $if: '{{ p.v != null }}', $key: '{{ p.name }}', $value: '{{ $index }}' }, c))
      .toEqual({ a: 0 });
    expect(await render({ $eachMap: '{{ nothing }}', $key: '{{ item }}', $value: 1 }, c)).toEqual({});
  });

  it('nested $each inside $eachMap', async () => {
    const c = {
      devices: [
        { id: 'AHU-1', points: [{ n: 'sat', v: 13 }, { n: 'rat', v: 22 }] },
        { id: 'AHU-2', points: [{ n: 'sat', v: 14 }] },
      ],
    };
    const out = await render({
      $eachMap: '{{ devices }}', $as: 'd', $key: '{{ d.id }}',
      $value: { count: '{{ $count(d.points) }}', metrics: [{ $each: '{{ d.points }}', $as: 'p', name: '{{ d.id & "/" & p.n }}', value: '{{ p.v }}' }] },
    }, c);
    expect(out).toEqual({
      'AHU-1': { count: 2, metrics: [{ name: 'AHU-1/sat', value: 13 }, { name: 'AHU-1/rat', value: 22 }] },
      'AHU-2': { count: 1, metrics: [{ name: 'AHU-2/sat', value: 14 }] },
    });
  });

  it('$if on a plain object removes it from objects and arrays', async () => {
    const out = await render({ a: { $if: '{{ params.flag }}', v: 1 }, b: { $if: '{{ $not(params.flag) }}', v: 2 }, c: [{ $if: '{{ false }}', v: 3 }, { v: 4 }] }, ctx);
    expect(out).toEqual({ a: { v: 1 }, c: [{ v: 4 }] });
    expect(await render({ $if: '{{ [] }}', v: 1 }, ctx)).toBeUndefined();
    expect(await render({ $if: true, v: 1 }, ctx)).toEqual({ v: 1 });
  });

  it('$merge deep-merges rendered parts left to right, with own keys last', async () => {
    const out = await render({
      $merge: [{ a: { b: 1, c: [1, 2] }, x: 1 }, '{{ {"a": {"d": params.x}} }}', '{{ nope }}', { a: { c: [3] } }],
      x: 2,
    }, ctx);
    expect(out).toEqual({ a: { b: 1, c: [3], d: 5 }, x: 2 });
    expect(await render({ $merge: [] }, ctx)).toEqual({});
  });

  it('$expr evaluates raw JSONata for the whole value', async () => {
    const c = { points: [{ v: 1 }, { v: 2 }] };
    expect(await render({ $expr: '$sum(points.v)' }, c)).toBe(3);
    expect(await render({ total: { $expr: '$sum(points.v)' }, list: { $expr: 'points.v' } }, c)).toEqual({ total: 3, list: [1, 2] });
    expect(await render({ a: { $expr: 'nothing' } }, c)).toEqual({});
  });

  it('keys may be templates', async () => {
    const c = { p: { externalName: 'sat', value: 13.2 }, k: 'two' };
    expect(await render({ '{{ p.externalName }}': { present_value: '{{ p.value }}' }, 'k_{{ k }}': 1, '{{ nope }}': 2, static: 3 }, c))
      .toEqual({ sat: { present_value: 13.2 }, k_two: 1, static: 3 });
  });

  it('unknown $-prefixed keys are literal keys', async () => {
    expect(await render({ $schema: 'x', a: 1 }, ctx)).toEqual({ $schema: 'x', a: 1 });
  });

  it('returns fresh objects on every render', async () => {
    const c = compileTemplate({ a: { b: 1 }, l: [1] });
    const r1 = await c.evaluate(ctx);
    r1.a.b = 2;
    r1.l.push(5);
    expect(await c.evaluate(ctx)).toEqual({ a: { b: 1 }, l: [1] });
  });

  it('reports compiled expressions', () => {
    const c = compileTemplate({ a: '{{ x }}', b: [{ $each: '{{ ys }}', $value: '{{ item }}' }], '{{ k }}': 1 });
    expect(c.expressions.sort()).toEqual(['item', 'k', 'x', 'ys']);
    expect(c.constant).toBe(false);
  });
});

describe('errors', () => {
  it('syntax errors carry path and expr with the prefix', async () => {
    const err = await expectTemplateError(
      () => compileTemplate({ points: [{ name: 'ok' }, { value: '{{ p.value + }}' }] }, { path: 'roles.edge.outbound[0].payload' }),
      { path: 'roles.edge.outbound[0].payload.points[1].value', expr: 'p.value +' });
    expect(err.message).toContain('roles.edge.outbound[0].payload.points[1].value');
    expect(err.detail).toMatch(/syntax/i);
  });

  it('paths quote odd keys and point into directives', async () => {
    await expectTemplateError(() => compileTemplate({ 'a b': '{{ ( }}' }, { path: 'x' }), { path: 'x["a b"]' });
    await expectTemplateError(() => compileTemplate([{ $each: '{{ ) }}' }], { path: 'p' }), { path: 'p[0].$each' });
    await expectTemplateError(() => compileTemplate({ $eachMap: '{{ x }}', $key: '{{ ] }}', $value: 1 }, { path: 'p' }), { path: 'p.$key' });
    await expectTemplateError(() => compileTemplate({ m: { $merge: [{ a: '{{ ( }}' }] } }), { path: 'm.$merge[0].a' });
  });

  it('structural errors', async () => {
    await expectTemplateError(() => compileTemplate({ a: { $each: '{{ x }}' } }), { path: 'a.$each' });
    await expectTemplateError(() => compileTemplate([{ $each: 'not braces' }]));
    await expectTemplateError(() => compileTemplate([{ $each: '{{ x }}', $as: 'not an id' }]));
    await expectTemplateError(() => compileTemplate({ $expr: 'a', b: 1 }));
    await expectTemplateError(() => compileTemplate({ $merge: {} }));
    await expectTemplateError(() => compileTemplate({ $key: '{{ x }}' }));
    await expectTemplateError(() => compileTemplate({ $eachMap: '{{ x }}', $key: '{{ k }}', $value: 1, extra: 2 }));
    await expectTemplateError(() => compileTemplate({ a: 'unterminated {{ x' }));
    await expectTemplateError(() => compileTemplate({ a: '{{ }}' }));
  });

  it('$eachMap over an array without $key fails at render', async () => {
    await expectTemplateError(() => render({ $eachMap: '{{ list }}', $value: 1 }, { list: [1] }));
  });

  it('evaluation errors are E_TEMPLATE with path and expr', async () => {
    const c = compileTemplate({ a: { b: '{{ $number("abc") }}' } }, { path: 'payload' });
    await expectTemplateError(() => c.evaluate(ctx), { path: 'payload.a.b', expr: '$number("abc")' });
    const c2 = compileTemplate({ t: "{{ $ts(now, {'zone': 'Not/AZone'}) }}" });
    const err = await expectTemplateError(() => c2.evaluate(ctx), { path: 't' });
    expect(err.message).toMatch(/time zone/);
  });
});

describe('functions: macros (§5.4)', () => {
  const functions = {
    topic: {
      params: ['dev', 'suffix'],
      body: "$replace($replace(params.prefix, '{registry}', params.registry_id), '{device}', dev) & '/' & suffix",
    },
    dbl: { params: ['v'], body: '$v * 2' },
    quad: { params: ['v'], body: '$dbl($dbl(v))' },
    now2: 'now + 1',
    useItem: { params: ['k'], body: 'p.name & ":" & k' },
  };

  it('macros callable with params bound as $name and name, seeing the route context', async () => {
    const c = compileTemplate({
      topic: "{{ $topic('AHU-1', 'events/pointset') }}",
      d: '{{ $dbl(21) }}', q: '{{ $quad(1) }}', n: '{{ $now2() }}',
    }, { functions });
    expect(await c.evaluate(ctx)).toEqual({ topic: 'site/ZZ/AHU-1/events/pointset', d: 42, q: 4, n: ctx.now + 1 });
  });

  it('macros see loop variables of the current scope', async () => {
    const c = compileTemplate([{ $each: '{{ points }}', $as: 'p', $value: "{{ $useItem('x') }}" }], { functions });
    expect(await c.evaluate({ points: [{ name: 'a' }, { name: 'b' }] })).toEqual(['a:x', 'b:x']);
  });

  it('macros also work in compileValue', async () => {
    expect(await compileValue('{{ $dbl(params.x) }}', { functions }).evaluate(ctx)).toBe(10);
  });

  it('bad macro bodies and names fail at compile with a functions.* path', async () => {
    await expectTemplateError(() => compileTemplate('x', { functions: { bad: { params: ['a'], body: '$a +' } } }), { path: 'functions.bad.body' });
    await expectTemplateError(() => compileTemplate('x', { functions: { 'bad-name': { body: '1' } } }));
    await expectTemplateError(() => compileTemplate('x', { functions: { f: { params: ['1x'], body: '1' } } }));
    await expectTemplateError(() => compileTemplate('x', { functions: { f: { params: [] } } }));
  });

  it('runtime macro errors point at the macro', async () => {
    const c = compileTemplate('{{ $boom() }}', { functions: { boom: { body: '$number("x")' } } });
    await expectTemplateError(() => c.evaluate(ctx), { path: 'functions.boom' });
  });
});

describe('registerFunctions and extraFunctions', () => {
  it('global registration is visible to compiled templates', async () => {
    const c = compileValue('{{ $triple(3) }}');
    registerFunctions({ triple: (x) => x * 3 });
    expect(await c.evaluate({})).toBe(9);
    registerFunctions({ $asyncTwice: { implementation: async (x) => x * 2 } });
    expect(await compileValue('{{ $asyncTwice(4) }}').evaluate({})).toBe(8);
    expect(() => registerFunctions({ nope: 5 })).toThrow();
  });

  it('per-compile extraFunctions (behaviors)', async () => {
    const c = compileValue('{{ $seqNext() }}', { extraFunctions: { seqNext: () => 7 } });
    expect(await c.evaluate({})).toBe(7);
  });

  it('built-ins shadow JSONata built-ins with the same name', async () => {
    expect(await compileValue('{{ $pad(7, 3) }}').evaluate({})).toBe('007');
    expect(await compileValue('{{ $round(2.5, 0) }}').evaluate({})).toBe(3);
  });
});

// ---------------------------------------------------------------- end-to-end shapes

describe('end-to-end: Electracom UDMI pointset', () => {
  const tpl = {
    version: '1.5.2',
    timestamp: "{{ $ts(now, {'zone': params.tz}) }}",
    points: {
      $eachMap: '{{ points }}', $as: 'p',
      $key: '{{ p.externalName }}',
      $value: { present_value: '{{ p.value }}' },
    },
  };
  const points = [
    { uuid: 'u1', externalName: 'supply_air_temperature_sensor', value: 13.4, ts: 1728400000000, units: 'DEGREES_CELSIUS', quality: 1 },
    { uuid: 'u2', externalName: 'zone_air_relative_humidity_sensor', value: 41.5, ts: 1728400000000, units: 'PERCENT_RELATIVE_HUMIDITY', quality: 1 },
    { uuid: 'u3', externalName: 'supply_fan_run_command', value: true, ts: 1728400000000, units: null, quality: 1 },
    { uuid: 'u4', externalName: 'unnamed', value: null, ts: 1728400000000, units: null, quality: 0 },
  ];

  it('renders the map keyed by DBO name with a local-offset timestamp', async () => {
    const out = await compileTemplate(tpl, { path: 'roles.edge.outbound[0].payload' })
      .evaluate({ ...ctx, params: { tz: 'Europe/London' }, points, group: { device: 'AHU-1' } });
    expect(out).toEqual({
      version: '1.5.2',
      timestamp: '2024-10-08T16:06:40.000+01:00',
      points: {
        supply_air_temperature_sensor: { present_value: 13.4 },
        zone_air_relative_humidity_sensor: { present_value: 41.5 },
        supply_fan_run_command: { present_value: true },
        unnamed: { present_value: null },
      },
    });
  });

  it('metadata variant with DBO units, from the same points', async () => {
    const meta = {
      timestamp: '{{ $ts(now) }}',
      version: '1.5.2',
      pointset: {
        points: {
          $eachMap: '{{ points }}', $as: 'p', $key: '{{ p.externalName }}',
          $value: { units: "{{ $units(p.units, 'dbo') }}", writable: '{{ p.writable ? true : "$omit" }}' },
        },
      },
    };
    const out = await render(meta, { ...ctx, points: points.map((p, i) => ({ ...p, writable: i === 2 })) });
    expect(out.pointset.points).toEqual({
      supply_air_temperature_sensor: { units: 'degrees_celsius' },
      zone_air_relative_humidity_sensor: { units: 'percent_relative_humidity' },
      supply_fan_run_command: { writable: true },
      unnamed: {},
    });
  });
});

describe('end-to-end: Microsoft SDLT shape (b)', () => {
  // Site envelope with a hoisted EventTime and an Events array.
  const tpl = {
    Site: '{{ params.site }}',
    EventTime: "{{ $ts($max(points.ts), {'digits': params.digits}) }}",
    IsIntegrity: "{{ trigger = 'heartbeat' ? 1 : 0 }}",
    Events: [{
      $each: '{{ points }}', $as: 'p',
      $if: '{{ $num(p.value) != null or $type(p.value) = "boolean" }}',
      Datapoint: "{{ $sanitize(p.externalName, ' ?=\",', '_') }}",
      Value: "{{ p.map.telemetryType = 'Alarm' ? $bool01(p.value, p.map.polarity) : $round($num(p.value), 3) }}",
      TelemetryType: "{{ $coalesce(p.map.telemetryType, 'Mechanical') }}",
      Quality: '{{ p.quality }}',
      EventTime: "{{ $ts(p.ts, {'digits': params.digits}) }}",
    }],
  };
  const points = [
    { externalName: 'B1 AHU1 SAT', value: 13.456789, ts: 1728400000123, quality: 1, map: { telemetryType: 'Mechanical' } },
    { externalName: 'B1=AHU1?Alarm', value: true, ts: 1728400000456, quality: 1, map: { telemetryType: 'Alarm', polarity: 'inverted' } },
    { externalName: 'B1 Meter kW', value: '42.5', ts: 1728399999000, quality: 0, map: {} },
    { externalName: 'B1 Mode', value: 'occupied', ts: 1728399999000, quality: 1, map: {} },
  ];

  it('renders the envelope with numeric-only values', async () => {
    const out = await compileTemplate(tpl).evaluate({ ...ctx, params: { site: 'MSFT-B1', digits: 4 }, points, trigger: 'heartbeat' });
    expect(out).toEqual({
      Site: 'MSFT-B1',
      EventTime: '2024-10-08T15:06:40.4560Z',
      IsIntegrity: 1,
      Events: [
        { Datapoint: 'B1_AHU1_SAT', Value: 13.457, TelemetryType: 'Mechanical', Quality: 1, EventTime: '2024-10-08T15:06:40.1230Z' },
        { Datapoint: 'B1_AHU1_Alarm', Value: 0, TelemetryType: 'Alarm', Quality: 1, EventTime: '2024-10-08T15:06:40.4560Z' },
        { Datapoint: 'B1_Meter_kW', Value: 42.5, TelemetryType: 'Mechanical', Quality: 0, EventTime: '2024-10-08T15:06:39.0000Z' },
      ],
    });
  });
});

describe('end-to-end: Sparkplug DDATA metrics', () => {
  const tpl = {
    timestamp: '{{ now }}',
    seq: '{{ seq }}',
    metrics: [{
      $each: '{{ points }}', $as: 'p',
      name: '{{ p.externalName }}',
      alias: '{{ $lookup(alias, p.uuid) }}',
      timestamp: '{{ p.ts }}',
      value: '{{ p.value }}',
      is_null: '{{ p.value = null ? true : "$omit" }}',
      datatype: "{{ $type(p.value) = 'boolean' ? 'Boolean' : ($type(p.value) = 'string' ? 'String' : '$omit') }}",
    }],
  };

  it('renders metrics with aliases, nulls and inferred datatypes', async () => {
    const points = [
      { uuid: 'u1', externalName: 'AHU-1/SAT', value: 13.2, ts: 1728400000000 },
      { uuid: 'u2', externalName: 'AHU-1/Fan', value: false, ts: 1728400000001 },
      { uuid: 'u3', externalName: 'AHU-1/Mode', value: 'auto', ts: 1728400000002 },
      { uuid: 'u4', externalName: 'AHU-1/Bad', value: null, ts: 1728400000003 },
    ];
    const out = await render(tpl, { ...ctx, points, seq: 3, alias: { u1: 11, u2: 12, u3: 13 } });
    expect(out).toEqual({
      timestamp: 1728400000000,
      seq: 3,
      metrics: [
        { name: 'AHU-1/SAT', alias: 11, timestamp: 1728400000000, value: 13.2 },
        { name: 'AHU-1/Fan', alias: 12, timestamp: 1728400000001, value: false, datatype: 'Boolean' },
        { name: 'AHU-1/Mode', alias: 13, timestamp: 1728400000002, value: 'auto', datatype: 'String' },
        { name: 'AHU-1/Bad', timestamp: 1728400000003, value: null, is_null: true },
      ],
    });
  });

  it('renders an OutboundWrite (DCMD) from writes', async () => {
    const dcmd = {
      timestamp: '{{ now }}',
      metrics: [{ $each: '{{ writes }}', $as: 'w', name: '{{ w.point.attrs.metric_name }}', value: '{{ w.value }}', is_null: '{{ w.value = null }}' }],
    };
    const writes = [{ point: { attrs: { metric_name: 'SP' } }, value: 21 }, { point: { attrs: { metric_name: 'Mode' } }, value: null, relinquish: true }];
    expect(await render(dcmd, { ...ctx, writes })).toEqual({
      timestamp: ctx.now,
      metrics: [{ name: 'SP', value: 21, is_null: false }, { name: 'Mode', value: null, is_null: true }],
    });
  });
});
