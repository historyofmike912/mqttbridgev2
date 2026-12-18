import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createRules, checkTimestamp } = require('../../lib/protocol/rules');
const { query } = require('../../lib/protocol/jsonpath');

const doc = {
  site: 'S',
  devices: [
    { name: 'A', points: [{ Datapoint: 'a1', Value: 1 }, { Datapoint: 'a 2', Value: 'x' }] },
    { name: 'B', points: [{ Datapoint: 'b1', Value: 2, nested: { Datapoint: 'deep' } }] },
  ],
  'odd key': { v: 1 },
};

describe('JSONPath-lite', () => {
  it('child, index, wildcard, recursive', () => {
    expect(query(doc, '$.site')).toEqual([{ path: '$.site', value: 'S' }]);
    expect(query(doc, '$')).toEqual([{ path: '$', value: doc }]);
    expect(query(doc, '$.devices[1].name')).toEqual([{ path: '$.devices[1].name', value: 'B' }]);
    expect(query(doc, '$.devices[-1].name')[0].value).toBe('B');
    expect(query(doc, '$.devices[*].name').map((m) => m.value)).toEqual(['A', 'B']);
    expect(query(doc, '$.devices.*.name').map((m) => m.value)).toEqual(['A', 'B']);
    expect(query(doc, '$..Datapoint').map((m) => [m.path, m.value])).toEqual([
      ['$.devices[0].points[0].Datapoint', 'a1'],
      ['$.devices[0].points[1].Datapoint', 'a 2'],
      ['$.devices[1].points[0].Datapoint', 'b1'],
      ['$.devices[1].points[0].nested.Datapoint', 'deep'],
    ]);
    expect(query(doc, "$['odd key'].v")).toEqual([{ path: '$["odd key"].v', value: 1 }]);
    expect(query(doc, '$.devices[*].points[*].Value').map((m) => m.value)).toEqual([1, 'x', 2]);
    expect(query(doc, '$..points[0].Value').map((m) => m.value)).toEqual([1, 2]);
    expect(query(doc, '$.nope.deeper')).toEqual([]);
    expect(query({ a: { b: 1 } }, '$..*').map((m) => m.path)).toEqual(['$.a', '$.a.b']);
  });
  it('rejects malformed paths', () => {
    expect(() => query(doc, 'a.b')).toThrow(/start with \$/);
    expect(() => query(doc, '$[x]')).toThrow();
    expect(() => query(doc, "$['a")).toThrow();
  });
});

describe('rules', () => {
  it('forbidden_chars (values and keys)', async () => {
    const r = createRules([{ rule: 'forbidden_chars', path: '$..Datapoint', chars: ' ?=",\n\r' }]);
    expect(await r.check(doc)).toEqual([
      { rule: 'forbidden_chars', path: '$.devices[0].points[1].Datapoint', message: '"a 2" contains forbidden " "', severity: 'error' },
    ]);
    const k = createRules([{ rule: 'forbidden_chars', path: '$.points', chars: ' ', target: 'keys' }]);
    expect((await k.check({ points: { ok: 1, 'bad key': 2 } }))[0].path).toBe('$.points["bad key"]');
  });

  it('numeric', async () => {
    const r = createRules([{ rule: 'numeric', path: '$..Value' }]);
    const issues = await r.check(doc);
    expect(issues.map((i) => i.path)).toEqual(['$.devices[0].points[1].Value']);
    expect(await r.check({ Value: NaN })).toHaveLength(1);
    expect(await r.check({ Value: null })).toHaveLength(1);
    expect(await r.check({ other: 1 })).toEqual([]);
  });

  it('required: no match fails', async () => {
    const r = createRules([{ rule: 'numeric', path: '$..Value', required: true }]);
    expect((await r.check({}))[0]).toMatchObject({ path: '$..Value', message: 'no value at this path' });
  });

  it('enum', async () => {
    const r = createRules([{ rule: 'enum', path: '$..TelemetryType', values: ['Electrical', 'Mechanical', 1] }]);
    expect(await r.check({ a: [{ TelemetryType: 'Electrical' }, { TelemetryType: 1 }] })).toEqual([]);
    const i = await r.check({ a: [{ TelemetryType: 'electrical' }, { TelemetryType: '1' }] });
    expect(i.map((x) => x.path)).toEqual(['$.a[0].TelemetryType', '$.a[1].TelemetryType']);
  });

  it('timestamp formats and digits', async () => {
    const r = createRules([{ rule: 'timestamp', path: '$..EventTime', format: 'iso_utc', digits: [3, 4] }]);
    expect(await r.check({ EventTime: '2024-10-08T15:06:40.123Z' })).toEqual([]);
    expect(await r.check({ EventTime: '2024-10-08T15:06:40.1234Z' })).toEqual([]);
    expect((await r.check({ EventTime: '2024-10-08T15:06:40Z' }))[0].message).toMatch(/3 or 4 fractional-second digits \(has 0\)/);
    expect((await r.check({ EventTime: '2024-10-08T15:06:40.123+01:00' }))[0].message).toMatch(/UTC/);
    expect((await r.check({ EventTime: 1728400000000 }))[0].message).toMatch(/ISO-8601/);
    expect(checkTimestamp('2024-10-08T15:06:40.123+01:00', 'iso')).toBeNull();
    expect(checkTimestamp('2024-13-08T15:06:40Z', 'iso')).toMatch(/not a valid date/);
    expect(checkTimestamp(1728400000000, 'epoch_ms')).toBeNull();
    expect(checkTimestamp(1728400000, 'epoch_ms')).toMatch(/seconds/);
    expect(checkTimestamp(1728400000, 'epoch_s')).toBeNull();
    expect(checkTimestamp(1728400000000, 'epoch_s')).toMatch(/milliseconds/);
    expect(checkTimestamp('x', 'epoch_s')).toMatch(/number/);
  });

  it('max_bytes uses ctx.bytes or the JSON size', async () => {
    const r = createRules([{ rule: 'max_bytes', value: 10 }]);
    expect(await r.check({ a: 1 })).toEqual([]);
    expect((await r.check({ a: 'long string here' }))[0]).toMatchObject({ path: '$', message: 'payload is 24 bytes; the limit is 10' });
    expect(await r.check({ a: 'long string here' }, { bytes: 5 })).toEqual([]);
    expect(await r.check('0123456789x')).toHaveLength(1);
    expect(await r.check({ base64: 'AAAA' })).toEqual([]);
  });

  it('unique: message scope', async () => {
    const r = createRules([{ rule: 'unique', path: '$..n' }]);
    const i = await r.check([{ n: 'a' }, { n: 'b' }, { n: 'a' }]);
    expect(i).toEqual([{ rule: 'unique', path: '$[2].n', message: 'duplicate value "a" (also at $[0].n)', severity: 'error' }]);
  });

  it('unique: integration scope across devices, republish is fine', async () => {
    const r = createRules([{ rule: 'unique', path: '$..n', scope: 'integration' }]);
    expect(await r.check([{ n: 'x' }, { n: 'y' }], { device: 'A' })).toEqual([]);
    expect(await r.check([{ n: 'x' }, { n: 'y' }], { device: 'A' })).toEqual([]);
    const dup = await r.check([{ n: 'x' }], { device: 'B' });
    expect(dup[0].message).toMatch(/already used by A \(scope integration\)/);
    // A stops publishing y; B may now take it
    await r.check([{ n: 'x' }], { device: 'A' });
    expect(await r.check([{ n: 'y' }], { device: 'B' })).toEqual([]);
    r.reset();
    expect(await r.check([{ n: 'x' }], { device: 'B' })).toEqual([]);
  });

  it('unique: device scope across routes for one device, independent per device', async () => {
    const r = createRules([{ rule: 'unique', path: '$..n', scope: 'device' }]);
    expect(await r.check([{ n: 'x' }], { device: 'A', route: 'r1' })).toEqual([]);
    expect(await r.check([{ n: 'x' }], { device: 'B', route: 'r1' })).toEqual([]);
    expect(await r.check([{ n: 'x' }], { device: 'A', route: 'r2' })).toHaveLength(1);
    expect(await r.check([{ n: 'x' }], { device: 'A', route: 'r1' })).toEqual([]);
  });

  it('json_schema against vendored UDMI 1.5.2 (file: refs resolve)', async () => {
    const r = createRules([{ rule: 'json_schema', schema: 'udmi/1.5.2/events_pointset.json' }]);
    const good = { timestamp: '2024-10-08T15:06:40.000Z', version: '1.5.2', points: { sat: { present_value: 13.4 } } };
    expect(await r.check(good)).toEqual([]);
    const bad = await r.check({ version: '1.5.2', points: { sat: { present_value: 1, bogus: 2 } } });
    expect(bad).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: 'json_schema', path: '$', message: "missing required property 'timestamp'" }),
        expect.objectContaining({ path: '$.points.sat', message: "unknown property 'bogus'" }),
      ]),
    );
    // state.json pulls in many file: refs
    const st = createRules([{ rule: 'json_schema', schema: 'udmi/1.5.2/state.json' }]);
    expect(Array.isArray(await st.check({}))).toBe(true);
  });

  it('json_schema with a sub-path and a fragment', async () => {
    const r = createRules([{ rule: 'json_schema', schema: 'udmi/1.5.2/events_pointset_point.json', path: '$.points.*' }]);
    const issues = await r.check({ points: { a: { present_value: 1 }, b: { nope: 1 } } });
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: '$.points.b', message: "unknown property 'nope'" })]));
    expect(issues.every((i) => i.path.startsWith('$.points.b'))).toBe(true);
  });

  it('json_schema errors at compile time for missing/escaping schemas', () => {
    expect(() => createRules([{ rule: 'json_schema', schema: 'udmi/none.json' }])).toThrow(/not found/);
    expect(() => createRules([{ rule: 'json_schema', schema: '../../package.json' }])).toThrow(/escapes/);
    const errors = [];
    createRules([{ rule: 'json_schema', schema: 'nope.json' }], { errors });
    expect(errors[0]).toMatchObject({ path: 'validation[0].schema' });
  });

  it('expr: truthy passes, uses ctx.vars and payload; checkSync skips it', async () => {
    const r = createRules([{ rule: 'expr', expr: '{{ $count(payload.points) <= params.max }}', message: 'too many points' }]);
    expect(await r.check({ points: [1, 2] }, { vars: { params: { max: 2 } } })).toEqual([]);
    expect(await r.check({ points: [1, 2, 3] }, { vars: { params: { max: 2 } } })).toEqual([
      { rule: 'expr', path: '$', message: 'too many points', severity: 'error' },
    ]);
    expect(r.checkSync({ points: [1, 2, 3] }, { vars: { params: { max: 2 } } })).toEqual([]);
  });

  it('expr compile errors carry the definition path', () => {
    const errors = [];
    createRules([{ rule: 'numeric', path: '$.a' }, { rule: 'expr', expr: '{{ (( }}' }], { errors });
    expect(errors[0].path).toMatch(/^validation\[1\]\.expr/);
  });

  it('routes filter, severity, message, name', async () => {
    const r = createRules([{ rule: 'numeric', path: '$.v', routes: ['a'], severity: 'warn', message: 'numbers only', name: 'num' }]);
    expect(await r.check({ v: 'x' }, { route: 'b' })).toEqual([]);
    expect(await r.check({ v: 'x' }, { route: 'a' })).toEqual([{ rule: 'num', path: '$.v', message: 'numbers only ("x" is not a finite number)', severity: 'warn' }]);
    expect(await r.check({ v: 'x' })).toHaveLength(1);
  });
});
