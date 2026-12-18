import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import { minimalDef } from './protocol-helpers.js';

const require = createRequire(import.meta.url);
const { compileDefinition, setBackends, parseDuration } = require('../../lib/protocol/compile');
const { createRules } = require('../../lib/protocol/rules');

const compile = (mutate, opts) => {
  const d = minimalDef();
  if (mutate) mutate(d);
  return compileDefinition(d, opts);
};

afterEach(() => setBackends(null));

describe('compileDefinition', () => {
  it('compiles every route, keyed by name, in definition order', async () => {
    const { compiled, errors } = compile((d) => {
      d.roles.host.inbound.push({ name: 'meta', topic: 'nf/{device}/meta', kind: 'metadata', point: { key: '{{ t.device }}', name: 'x' } });
      d.roles.host.writes = { group: '{{ w.point.attrs.dev }}', topic: 'nf/{{ group }}/cmd', payload: { v: '{{ writes[0].value }}' } };
    });
    expect(errors).toEqual([]);
    expect(compiled.id).toBe('mini');
    expect(compiled.roles.host.inboundOrder).toEqual(['values', 'meta']);
    expect(Object.keys(compiled.roles.host.inbound)).toEqual(['values', 'meta']);
    expect(compiled.roles.edge.outboundOrder).toEqual(['values']);
    expect(compiled.route('edge', 'values').triggers).toEqual(['interval', 'cov']);
    expect(compiled.route('host', 'writes').codec).toBe('j');
    expect(compiled.route('host', 'nope')).toBeNull();
    expect(compiled.route('edge', 'values').codec).toBe('j');

    const ob = compiled.roles.edge.outbound.values;
    const ctx = { params: { prefix: 'nf' }, group: { device: 'AHU-1' }, points: [{ externalName: 'sat', value: 13.4 }] };
    expect(await ob.topic.evaluate(ctx)).toBe('nf/AHU-1/values');
    expect(await ob.payload.evaluate(ctx)).toEqual({ points: [{ name: 'sat', value: 13.4 }] });

    const ib = compiled.roles.host.inbound.values;
    expect(ib.kinds).toEqual(['data']);
    expect(ib.needsBinding).toBe(true);
    expect(ib.pattern).toBeNull();
    const pat = await ib.bindPattern({ params: { prefix: 'site' } });
    expect(pat.filter).toBe('site/+/values');
    expect(pat.match('site/D1/values')).toEqual({ device: 'D1' });
    expect(ib.foreach.as).toBe('pt');
    expect(await ib.point.key.evaluate({ t: { device: 'D1' }, pt: { name: 'a' } })).toBe('D1/a');
    expect(compiled.roles.host.inbound.meta.pattern.match('nf/X/meta')).toEqual({ device: 'X' });

    expect(compiled.roles.edge.export.group).toBe('device');
    expect(compiled.roles.host.identity.layer).toBeTruthy();
    expect(compiled.definition.metadata.id).toBe('mini');
  });

  it('default codec: single codec, implicit json, or error when ambiguous', () => {
    const none = compile((d) => delete d.codecs);
    expect(none.errors).toEqual([]);
    expect(none.compiled.codecs.json).toEqual({ type: 'json' });
    expect(none.compiled.route('edge', 'values').codec).toBe('json');
    const two = compile((d) => (d.codecs.t = { type: 'text' }));
    expect(two.errors.map((e) => e.path).sort()).toEqual(['roles.edge.outbound[0].codec', 'roles.host.inbound[0].codec']);
    const unknown = compile((d) => (d.roles.edge.outbound[0].codec = 'zz'));
    expect(unknown.errors[0]).toMatchObject({ path: 'roles.edge.outbound[0].codec', message: "unknown codec 'zz' (defined: j)" });
  });

  it('collects template errors with definition paths', () => {
    const { compiled, errors } = compile((d) => {
      d.roles.edge.outbound[0].payload = { a: { b: '{{ $$$ ( }}' } };
      d.roles.host.inbound[0].point.name = '{{ unclosed';
      d.roles.edge.outbound[0].topic = 'a/+/b';
    });
    expect(compiled).toBeNull();
    const paths = errors.map((e) => e.path);
    expect(paths.some((p) => p.startsWith('roles.edge.outbound[0].payload.a.b'))).toBe(true);
    expect(paths.some((p) => p.startsWith('roles.host.inbound[0].point.name'))).toBe(true);
    expect(errors.find((e) => e.path === 'roles.edge.outbound[0].topic').message).toMatch(/\+ or #/);
    expect(errors.every((e) => e.code)).toBe(true);
  });

  it('expression fields require a single {{ }} (point.key too)', () => {
    const { errors } = compile((d) => {
      d.roles.host.inbound[0].point.key = 'literal-key';
    });
    expect(errors[0]).toMatchObject({ path: 'roles.host.inbound[0].point.key' });
  });

  it('topic pattern errors carry the route path', () => {
    const { errors } = compile((d) => (d.roles.host.inbound[0].topic = 'a/{x?}/b'));
    expect(errors[0]).toMatchObject({ path: 'roles.host.inbound[0].topic', code: 'E_TOPIC' });
  });

  it('an inbound topic may be a list of patterns: first match wins, errors carry the item path', async () => {
    const { compiled, errors } = compile((d) => (d.roles.host.inbound[0].topic = ['{{ params.prefix }}/{device}/values', '{device}/values']));
    expect(errors).toEqual([]);
    const ib = compiled.roles.host.inbound.values;
    expect(ib.needsBinding).toBe(true);
    const pat = await ib.bindPattern({ params: { prefix: 'site' } });
    expect(pat.filters).toEqual(['site/+/values', '+/values']);
    expect(pat.match('site/D1/values')).toEqual({ device: 'D1' });
    expect(pat.match('D2/values')).toEqual({ device: 'D2' });

    const bad = compile((d) => (d.roles.host.inbound[0].topic = ['nf/{device}/values', 'a/{x?}/b']));
    expect(bad.errors[0]).toMatchObject({ path: 'roles.host.inbound[0].topic[1]', code: 'E_TOPIC' });
  });

  it('semantic checks: duplicates, missing mappings, fixture and rule references, param defaults', () => {
    const { errors } = compile((d) => {
      d.roles.host.inbound.push({ ...d.roles.host.inbound[0] });
      d.roles.host.inbound.push({ name: 'w', topic: 'x', kind: 'write' });
      d.roles.host.inbound.push({ name: 'm', topic: 'y', kind: 'metadata' });
      d.parameters.push({ name: 'n', type: 'integer', default: 1.5 }, { name: 'n', type: 'duration', default: 'soon' });
      d.validation = [{ rule: 'numeric', path: '$.v', routes: ['nope'] }];
      d.fixtures = [
        { name: 'f', role: 'edge', route: 'missing', expect: {} },
        { name: 'f', role: 'edge', expect: {} },
      ];
    });
    const msgs = errors.map((e) => `${e.path}: ${e.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        "roles.host.inbound[1].name: duplicate route name 'values'",
        'roles.host.inbound[2]: kind write needs a write mapping',
        'roles.host.inbound[3]: kind metadata needs a point mapping',
        'parameters[1].default: default must be an integer',
        "parameters[2].name: duplicate parameter 'n'",
        "parameters[2].default: invalid duration 'soon'",
        "validation[0].routes[0]: unknown outbound route 'nope'",
        "fixtures[0].route: unknown edge route 'missing'",
        "fixtures[1].name: duplicate fixture 'f'",
      ]),
    );
  });

  it('fixtures referencing a missing role fail', () => {
    const { errors } = compile((d) => {
      delete d.roles.host;
      d.fixtures = [{ name: 'f', role: 'host', expect: {} }];
    });
    expect(errors[0]).toMatchObject({ path: 'fixtures[0].role', message: 'definition has no host role' });
  });

  it('writes.patch compiles in patch mode ($delete sentinel)', async () => {
    const T = require('../../lib/template');
    const { compiled, errors } = compile((d) => {
      d.roles.host.writes = { document: 'config', patch: { pointset: { points: { a: { set_value: '$delete' } } } } };
    });
    expect(errors).toEqual([]);
    const out = await compiled.roles.host.writes.patch.evaluate({});
    expect(T.isDelete(out.pointset.points.a.set_value)).toBe(true);
  });

  it('macros from functions: are usable; bad bodies are reported', async () => {
    const ok = compile((d) => {
      d.functions = { topic: { params: ['dev', 'suffix'], body: "params.prefix & '/' & dev & '/' & suffix" } };
      d.roles.edge.outbound[0].topic = "{{ $topic(group.device, 'v') }}";
    });
    expect(ok.errors).toEqual([]);
    expect(await ok.compiled.route('edge', 'values').topic.evaluate({ params: { prefix: 'p' }, group: { device: 'D' } })).toBe('p/D/v');
    const bad = compile((d) => (d.functions = { f: { body: '(((' } }));
    expect(bad.errors[0].path).toMatch(/^functions\.f/);
  });

  it('withFunctions recompiles with behavior extraFunctions', async () => {
    const { compiled } = compile((d) => (d.roles.edge.outbound[0].topic = '{{ $seqTopic() }}'));
    const c2 = compiled.withFunctions({ seqTopic: () => 'seq/1' });
    expect(await c2.route('edge', 'values').topic.evaluate({})).toBe('seq/1');
  });

  it('writePolicy, export and params()', async () => {
    const { compiled } = compile((d) => {
      d.writePolicy = { allow: '{{ p.writable }}', contextName: 'mqtt:{{ integration.id }}', lifetime: '{{ 1000 }}', priority: 8 };
      d.parameters.push({ name: 'every', type: 'duration', default: '30s' });
      d.roles.edge.export.group = '{{ p.attrs.floor }}';
    });
    expect(await compiled.writePolicy.allow.evaluate({ p: { writable: true } })).toBe(true);
    expect(await compiled.writePolicy.contextName.evaluate({ integration: { id: 'i' } })).toBe('mqtt:i');
    expect(await compiled.writePolicy.lifetime.evaluate({})).toBe(1000);
    expect(compiled.writePolicy.priority).toBeNull();
    expect(typeof compiled.roles.edge.export.group.evaluate).toBe('function');
    expect(compiled.params({ prefix: 'x' })).toEqual({ prefix: 'x', every: 30000 });
    expect(parseDuration('500ms')).toBe(500);
    expect(parseDuration(2)).toBe(2000);
    expect(parseDuration('1.5h')).toBe(5400000);
  });

  it('validation rules are compiled onto the protocol', async () => {
    const { compiled } = compile((d) => (d.validation = [{ rule: 'numeric', path: '$.points[*].value' }]));
    expect(await compiled.rules.check({ points: [{ value: 'x' }] }, { route: 'values' })).toHaveLength(1);
  });

  it('json_schema fragment refs', async () => {
    const r = createRules([{ rule: 'json_schema', schema: 'udmi/1.5.2/common.json#/definitions/mode' }]);
    expect(Array.isArray(await r.check('active'))).toBe(true);
  });

  it('uses injected backends (dependency isolated in compile.js)', () => {
    const calls = [];
    const fake = { evaluate: async () => 'x' };
    setBackends({
      template: {
        compileValue: (v, o) => (calls.push(['value', o.path]), fake),
        compileTemplate: (v, o) => (calls.push(['tpl', o.path]), fake),
      },
      topic: { compilePattern: () => ({ filter: '#', match: () => ({}) }), compilePatternAsync: async () => ({}) },
    });
    const { errors } = compile();
    expect(errors).toEqual([]);
    expect(calls).toEqual(expect.arrayContaining([['tpl', 'roles.edge.outbound[0].payload'], ['value', 'roles.host.inbound[0].point.key']]));
  });
});
