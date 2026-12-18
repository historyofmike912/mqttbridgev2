import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { minimalDef, clone } from './protocol-helpers.js';

const require = createRequire(import.meta.url);
const { schemaErrors } = require('../../lib/protocol/schema');
const schema = require('../../protocols/schema/protocol.schema.json');

const errs = (mutate) => {
  const d = minimalDef();
  mutate(d);
  return schemaErrors(d);
};

describe('protocol.schema.json', () => {
  it('is draft 2020-12 and every property has a description', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    const missing = [];
    const walk = (s, p) => {
      if (!s || typeof s !== 'object') return;
      if (s.properties) {
        for (const [k, v] of Object.entries(s.properties)) {
          if (!v.description && !(v.$ref && schema.$defs[v.$ref.split('/').pop()].description)) missing.push(`${p}.${k}`);
          walk(v, `${p}.${k}`);
        }
      }
      for (const key of ['items', 'additionalProperties']) if (s[key] && typeof s[key] === 'object') walk(s[key], `${p}[${key}]`);
      for (const key of ['oneOf', 'anyOf', 'allOf']) (s[key] || []).forEach((x, i) => walk(x, `${p}.${key}[${i}]`));
    };
    walk(schema, '$');
    for (const [k, v] of Object.entries(schema.$defs)) walk(v, `$defs.${k}`);
    expect(missing).toEqual([]);
  });

  it('accepts the minimal definition and a feature-rich one', () => {
    expect(schemaErrors(minimalDef())).toEqual([]);
    const d = minimalDef({
      metadata: { id: 'rich-1', name: 'Rich', version: '1.2.3-beta.1+build', description: 'x', homepage: 'https://example.com', tags: ['a'] },
      extends: null,
      connection: { protocolVersions: ['3.1.1', '5'], minQos: 0, maxQos: 2, retain: 'allowed', providers: ['generic', 'aws-iot'] },
      codecs: { j: { type: 'json', numbers: 'native', nan: 'null' }, t: { type: 'text', encoding: 'utf8' }, r: { type: 'raw' }, s: { type: 'sparkplug_b', compression: 'gzip', format: 'json' } },
      functions: { topic: { params: ['dev', 'suffix'], body: "dev & '/' & suffix" } },
      writePolicy: {
        enabled: true, allow: '{{ p.writable }}', priority: 10, context: 'device', contextName: 'mqtt:{{ integration.id }}',
        lifetime: '30m', extendOnWrite: true, onConflict: 'yield', onLocalOverride: 'reassert', reassertAfter: '5s', onError: 'keep',
        relinquish: ['onNull', 'onAbsent'], onDisconnect: 'release_after:5m', dedupe: true, confirm: 'echo:10s',
      },
      validation: [
        { rule: 'json_schema', schema: 'udmi/1.5.2/events_pointset.json', routes: ['values'] },
        { rule: 'forbidden_chars', path: '$..name', chars: ' ?' },
        { rule: 'unique', path: '$..name', scope: 'integration' },
        { rule: 'numeric', path: '$..value' },
        { rule: 'enum', path: '$..t', values: ['a'] },
        { rule: 'timestamp', path: '$..ts', format: 'iso_utc', digits: [3, 4] },
        { rule: 'max_bytes', value: 1000 },
        { rule: 'expr', expr: '{{ true }}', message: 'm' },
      ],
      fixtures: [
        { name: 'f1', role: 'host', route: 'values', given: {}, inbound: { topic: 'nf/a/values', payload: { points: [] } }, expect: { points: [] } },
        { name: 'f2', role: 'edge', inbound: { topic: 'x', payload_b64: 'AA==' }, expect: { writes: [], exact: true } },
      ],
    });
    d.roles.edge.behaviors = { scheduler: { interval: '1m' }, pinned_names: true };
    d.roles.edge.outbound[0] = {
      ...d.roles.edge.outbound[0], codec: 'j', trigger: ['interval', 'event:rebirth'], group: '{{ p.attrs.floor }}', when: '{{ true }}',
      qos: 1, retain: false, paging: { maxItems: 100, maxBytes: 4096 }, properties: { contentType: 'application/json', userProperties: { k: '{{ 1 }}' } },
    };
    d.roles.edge.inbound = [{ name: 'cfg', topic: '{prefix...}/config', codec: 'j', kind: ['config', 'write'], foreach: { path: '{{ msg.points }}', as: ['k', 'v'] }, write: { target: '{{ k }}', device: '{{ t.device }}', value: '{{ v.value }}', relinquish: '{{ v.value = null }}' } }];
    d.roles.host = {
      ...d.roles.host,
      behaviors: { alias_table: {} },
      identity: { layer: 'hpl:x', uuid: { namespace: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', key: '{{ k }}', algorithm: 'md5' } },
      subscribe: [{ topic: 'spBv1.0/{{ params.prefix }}/#', qos: 0 }, 'other/#'],
      writes: { group: '{{ w.point.attrs.node }}', topic: 'a/b', codec: 'j', qos: 0, payload: { metrics: [] }, confirm: { mode: 'echo', timeout: '10s' } },
    };
    d.roles.host.inbound[0] = { ...d.roles.host.inbound[0], codec: 'j', final: true, when: '{{ true }}', capture: { etag: '{{ msg.etag }}' }, event: { name: 'rebirth', data: '{{ msg }}' }, point: { ...d.roles.host.inbound[0].point, attrs: { '*': '{{ m.properties }}' }, writable: true, historical: '{{ false }}', membership: 'replace', enum: ['a', 'b'], timestamp: 5 } };
    expect(schemaErrors(d)).toEqual([]);
  });

  const cases = [
    ['wrong apiVersion', (d) => (d.apiVersion = 'v2'), [['apiVersion', 'must be "nf.mqtt/v1"']]],
    ['missing metadata.id', (d) => delete d.metadata.id, [['metadata.id', 'is required']]],
    ['bad id pattern', (d) => (d.metadata.id = 'Bad_ID'), [['metadata.id', /must match pattern.*registry id/]]],
    ['bad semver', (d) => (d.metadata.version = '1.0'), [['metadata.version', /must match pattern/]]],
    ['no roles', (d) => (d.roles = {}), [['roles', /must NOT have fewer than 1 properties/]]],
    ['unknown top-level key with suggestion', (d) => (d.paramters = []), [['paramters', "unknown property 'paramters' (did you mean 'parameters'?)"]]],
    ['x- extension allowed', (d) => (d['x-notes'] = 'ok'), []],
    ['unknown route key', (d) => (d.roles.edge.outbound[0].topik = 'x'), [['roles.edge.outbound[0].topik', "unknown property 'topik' (did you mean 'topic'?)"]]],
    ['bad qos', (d) => (d.roles.edge.outbound[0].qos = 3), [['roles.edge.outbound[0].qos', 'must be one of: 0, 1, 2']]],
    ['bad trigger', (d) => (d.roles.edge.outbound[0].trigger = 'often'), [['roles.edge.outbound[0].trigger', /must be/]]],
    ['bad trigger in list', (d) => (d.roles.edge.outbound[0].trigger = ['cov', 'often']), [['roles.edge.outbound[0].trigger[1]', /must be/]]],
    ['when without braces', (d) => (d.roles.host.inbound[0].when = 't.node = 1'), [['roles.host.inbound[0].when', /single \{\{ expression \}\}/]]],
    ['foreach.path without braces', (d) => (d.roles.host.inbound[0].foreach.path = 'msg.points'), [['roles.host.inbound[0].foreach.path', /single \{\{ expression \}\}/]]],
    ['missing route kind', (d) => delete d.roles.host.inbound[0].kind, [['roles.host.inbound[0].kind', 'is required']]],
    ['bad kind', (d) => (d.roles.host.inbound[0].kind = 'telemetry'), [['roles.host.inbound[0].kind', /must be .*"data"/]]],
    ['bad codec type', (d) => (d.codecs.j.type = 'xml'), [['codecs.j.type', /must be one of/]]],
    ['codec option for wrong type', (d) => (d.codecs.j.compression = 'gzip'), [['codecs.j.compression', "property 'compression' is not allowed here"]]],
    ['bad nan policy', (d) => (d.codecs.j.nan = 'zero'), [['codecs.j.nan', /"drop", "null", "error"/]]],
    ['bad parameter type', (d) => (d.parameters[0].type = 'text'), [['parameters[0].type', /must be one of/]]],
    ['enum param without enum', (d) => (d.parameters[0] = { name: 'e', type: 'enum' }), [['parameters[0].enum', 'is required']]],
    ['bad parameter name', (d) => (d.parameters[0].name = 'Prefix'), [['parameters[0].name', /must match pattern/]]],
    ['bad duration', (d) => (d.writePolicy = { reassertAfter: '5 minutes' }), [['writePolicy.reassertAfter', /must be/]]],
    ['bad onDisconnect', (d) => (d.writePolicy = { onDisconnect: 'release_after:soon' }), [['writePolicy.onDisconnect', /must be/]]],
    ['priority out of range', (d) => (d.writePolicy = { priority: 17 }), [['writePolicy.priority', /must be/]]],
    ['bad behavior name', (d) => (d.roles.edge.behaviors = { 'Bad-Name': {} }), [['roles.edge.behaviors["Bad-Name"]', /invalid name/]]],
    ['rule missing required field', (d) => (d.validation = [{ rule: 'forbidden_chars', path: '$..x' }]), [['validation[0].chars', 'is required']]],
    ['unknown rule', (d) => (d.validation = [{ rule: 'regex' }]), [['validation[0].rule', /must be one of/]]],
    ['bad jsonpath', (d) => (d.validation = [{ rule: 'numeric', path: 'a.b' }]), [['validation[0].path', /must match pattern/]]],
    ['fixture missing expect', (d) => (d.fixtures = [{ name: 'f', role: 'edge' }]), [['fixtures[0].expect', 'is required']]],
    ['fixture inbound needs payload', (d) => (d.fixtures = [{ name: 'f', role: 'host', inbound: { topic: 'x' }, expect: {} }]), [['fixtures[0].inbound', /must match exactly one schema/]]],
    ['bad uuid namespace', (d) => (d.roles.host.identity.uuid = { namespace: 'nope' }), [['roles.host.identity.uuid.namespace', /must match pattern/]]],
    ['bad homepage', (d) => (d.metadata.homepage = 'not a url'), [['metadata.homepage', /must match format "uri"/]]],
  ];

  for (const [name, mutate, expected] of cases) {
    it(`rejects: ${name}`, () => {
      const e = errs(mutate);
      if (!expected.length) {
        expect(e).toEqual([]);
        return;
      }
      for (const [p, msg] of expected) {
        const hit = e.find((x) => x.path === p && (msg instanceof RegExp ? msg.test(x.message) : x.message === msg));
        expect(hit, `${p} ${msg} in ${JSON.stringify(e)}`).toBeTruthy();
        expect(hit.code).toBe('E_SCHEMA');
      }
    });
  }

  it('reports several errors at once', () => {
    const e = errs((d) => {
      d.roles.edge.outbound[0].qos = 9;
      d.roles.host.inbound[0].kind = 'x';
      delete d.metadata.name;
    });
    expect(e.length).toBeGreaterThanOrEqual(3);
  });

  void clone;
});
