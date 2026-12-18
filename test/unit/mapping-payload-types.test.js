import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { assetAllows, payloadTypeList, normalizePayloadType } = require('../../lib/mapping/payload-types');
const { templatesToOverrides, parsePayload } = require('../../lib/mapping/templates');
const { importMapping } = require('../../lib/mapping');

describe('mapping: per-asset payload types', () => {
  it('normalizes names: case, spaces and a leading events/', () => {
    expect(normalizePayloadType(' Events/Pointset ')).toBe('pointset');
    expect(normalizePayloadType('state')).toBe('state');
    expect(payloadTypeList('metadata; events/pointset | state, config')).toEqual(['metadata', 'pointset', 'state', 'config']);
    expect(payloadTypeList(['State', 'events/pointset'])).toEqual(['state', 'pointset']);
    expect(payloadTypeList('')).toEqual([]);
  });

  it('no payload types (or *, all) allows every route', () => {
    expect(assetAllows(undefined, 'metadata')).toBe(true);
    expect(assetAllows({}, 'metadata')).toBe(true);
    expect(assetAllows({ payloadTypes: [] }, 'metadata')).toBe(true);
    expect(assetAllows({ payloadTypes: '*' }, 'metadata')).toBe(true);
    expect(assetAllows({ payloadTypes: ['all'] }, 'config')).toBe(true);
  });

  it('a list allows only the routes it names', () => {
    const a = { payloadTypes: ['events/pointset', 'state'] };
    expect(assetAllows(a, 'pointset')).toBe(true);
    expect(assetAllows(a, 'state')).toBe(true);
    expect(assetAllows(a, 'metadata')).toBe(false);
    expect(assetAllows(a, 'config')).toBe(false);
  });

  it('the assets CSV column becomes a list on import', () => {
    const { mapping } = importMapping({ assets: 'Device,Payload Types\nAHU-1,"metadata,state,events/pointset"\n' });
    expect(mapping.assets[0]).toMatchObject({ device: 'AHU-1', payloadTypes: ['metadata', 'state', 'events/pointset'] });
    expect(assetAllows(mapping.assets[0], 'config')).toBe(false);
  });
});

describe('mapping: message templates (templates tab) → route overrides', () => {
  const def = {
    metadata: { id: 'p' },
    roles: { edge: { outbound: [{ name: 'pointset' }, { name: 'state' }], inbound: [{ name: 'config' }] } },
  };

  it('turns rows into outbound and inbound overrides by route name', () => {
    const r = templatesToOverrides([
      { messageType: 'events/pointset', topic: "{{ 'x/' & group.device }}", payload: '{"v": "{{ points[0].value }}"}', qos: 1, retain: 'false' },
      { messageType: 'config', topic: '{site}/{device}/config' },
      { messageType: 'state', description: 'nothing to change' },
    ], def, 'edge');
    expect(r.errors).toEqual([]);
    expect(r.overrides).toEqual({
      roles: {
        edge: {
          outbound: [{ name: 'pointset', topic: "{{ 'x/' & group.device }}", payload: { $replace: true, v: '{{ points[0].value }}' }, qos: 1, retain: false }],
          inbound: [{ name: 'config', topic: '{site}/{device}/config' }],
        },
      },
    });
    expect(r.applied.map((a) => a.route)).toEqual(['pointset', 'config']);
  });

  it('accepts YAML payloads and keeps a single expression as an expression', () => {
    expect(parsePayload('a: 1\nb:\n  c: "{{ now }}"')).toEqual({ a: 1, b: { c: '{{ now }}' } });
    expect(parsePayload('{{ {"v": points[0].value} }}')).toBe('{{ {"v": points[0].value} }}');
  });

  it('reports unknown message types, bad payloads and payloads on inbound routes', () => {
    const r = templatesToOverrides([
      { messageType: 'events/discovery', topic: 'x' },
      { messageType: 'pointset', payload: '{bad: [' },
      { messageType: 'config', payload: '{"a": 1}' },
      { topic: 'x' },
    ], def, 'edge');
    expect(r.errors).toHaveLength(4);
    expect(r.errors[0]).toMatch(/row 2: "events\/discovery" is not a edge route of p/);
    expect(r.errors[1]).toMatch(/row 3: payload is not valid JSON or YAML/);
    expect(r.errors[2]).toMatch(/row 4: config is an inbound route/);
    expect(r.errors[3]).toMatch(/row 5: no message type/);
    expect(r.overrides).toBe(null);
  });

  it('no rows, no overrides', () => {
    expect(templatesToOverrides(undefined, def, 'edge')).toEqual({ overrides: null, errors: [], applied: [] });
  });
});
