import { describe, it, expect } from 'vitest';
import {
  getPath, setPath, fieldsFromSchema, visibleFields, applyLocks, enforceLocks, coerceInput, formatInput,
  validateValue, validateObject, applyDefaults, fieldsFromParameters, groupFields, isSecretSchema,
} from '../../static/js/lib/schema-form.mjs';
import { FALLBACK_PROFILE_SCHEMA } from '../../static/js/lib/providers.mjs';

describe('ui schema-form paths', () => {
  it('gets and sets dotted paths, pruning empty parents on delete', () => {
    const o = {};
    setPath(o, 'tls.ca', { secretRef: 'x' });
    expect(getPath(o, 'tls.ca.secretRef')).toBe('x');
    setPath(o, 'tls.ca', undefined);
    expect(o).toEqual({});
    expect(getPath({ a: 1 }, 'a.b.c')).toBeUndefined();
    const p = { a: 'str' };
    setPath(p, 'a.b', 1);
    expect(p).toEqual({ a: { b: 1 } });
  });
});

describe('ui fieldsFromSchema', () => {
  const fields = fieldsFromSchema(FALLBACK_PROFILE_SCHEMA);
  const byPath = Object.fromEntries(fields.map((f) => [f.path, f]));
  it('flattens nested objects and detects secrets', () => {
    expect(byPath['tls.ca'].type).toBe('secret');
    expect(byPath.password.type).toBe('secret');
    expect(byPath['tls.minVersion'].type).toBe('enum');
    expect(byPath['tls.minVersion'].group).toBe('TLS');
    expect(byPath.servers.type).toBe('string[]');
    expect(byPath.port.type).toBe('integer');
    expect(byPath.host.required).toBe(true);
  });
  it('inherits x-provider and x-advanced from parents', () => {
    expect(byPath['aws.region'].providers).toEqual(['aws-iot']);
    expect(byPath['reconnect.maxDelayMs'].advanced).toBe(true);
    expect(byPath.host.providers).toBeNull();
  });
  it('orders x-order fields before unannotated top-level groups', () => {
    expect(byPath.host.order).toBeLessThan(byPath['tls.ca'].order);
    expect(byPath['tls.ca'].order).toBeLessThan(byPath['tls.cert'].order);
  });
  it('resolves $ref and secretRef alternatives', () => {
    const schema = {
      $defs: { secret: { type: 'object', properties: { secretRef: { type: 'string' } } } },
      type: 'object',
      properties: { key: { $ref: '#/$defs/secret', title: 'Key' }, pw: { anyOf: [{ type: 'string' }, { $ref: '#/$defs/secret' }] } },
    };
    const f = fieldsFromSchema(schema);
    expect(f.map((x) => [x.path, x.type, x.title])).toEqual([['key', 'secret', 'Key'], ['pw', 'secret', 'Pw']]);
    expect(isSecretSchema({ type: 'string' }, schema)).toBe(false);
  });
  it('filters by provider and x-show-if', () => {
    const v = visibleFields(fields, { transport: 'tls', aws: { authMode: 'x509' } }, 'aws-iot');
    const paths = v.map((f) => f.path);
    expect(paths).toContain('aws.region');
    expect(paths).not.toContain('aws.authorizerName');
    expect(paths).not.toContain('azureIotHub.deviceId');
    expect(paths).not.toContain('path');
    const v2 = visibleFields(fields, { transport: 'wss', aws: { authMode: 'custom-authorizer' } }, 'aws-iot').map((f) => f.path);
    expect(v2).toContain('path');
    expect(v2).toContain('aws.authorizerName');
  });
  it('applies and enforces locks', () => {
    const locked = applyLocks(fields, [{ field: 'port', value: 443, reason: 'r' }]);
    const port = locked.find((f) => f.path === 'port');
    expect(port).toMatchObject({ locked: true, lockValue: 443, lockReason: 'r' });
    expect(fields.find((f) => f.path === 'port').locked).toBeUndefined();
    expect(enforceLocks({ port: 1 }, [{ field: 'port', value: 443 }, { field: 'password', value: undefined }])).toEqual({ port: 443 });
  });
});

describe('ui coercion and validation', () => {
  const f = (type, extra = {}) => ({ path: 'x', title: 'X', type, required: false, ...extra });
  it('coerces typed inputs', () => {
    expect(coerceInput(f('integer'), '42')).toEqual({ value: 42 });
    expect(coerceInput(f('integer'), '4.2').error).toBeTruthy();
    expect(coerceInput(f('number'), '4.2')).toEqual({ value: 4.2 });
    expect(coerceInput(f('number'), 'abc').error).toBeTruthy();
    expect(coerceInput(f('enum', { enum: [0, 1, 2] }), '1')).toEqual({ value: 1 });
    expect(coerceInput(f('string[]'), 'a, b,,c')).toEqual({ value: ['a', 'b', 'c'] });
    expect(coerceInput(f('json'), '{"a":1}')).toEqual({ value: { a: 1 } });
    expect(coerceInput(f('json'), '{').error).toMatch(/JSON/);
    expect(coerceInput(f('string'), '   ')).toEqual({ value: undefined });
    expect(coerceInput(f('boolean'), false)).toEqual({ value: false });
  });
  it('formats values for inputs', () => {
    expect(formatInput(f('string[]'), ['a', 'b'])).toBe('a, b');
    expect(formatInput(f('json'), { a: 1 })).toBe('{\n  "a": 1\n}');
    expect(formatInput(f('string'), undefined)).toBe('');
  });
  it('validates required, range, pattern and duration', () => {
    expect(validateValue(f('string', { required: true }), undefined)).toBe('required');
    expect(validateValue(f('integer', { minimum: 1, maximum: 10 }), 0)).toMatch(/≥ 1/);
    expect(validateValue(f('integer', { minimum: 1, maximum: 10 }), 11)).toMatch(/≤ 10/);
    expect(validateValue(f('string', { pattern: '^[a-z]+$' }), 'ABC')).toMatch(/match/);
    expect(validateValue(f('duration'), '5m')).toBeNull();
    expect(validateValue(f('duration'), '5 minutes')).toMatch(/duration/);
  });
  it('validates objects with pending secrets', () => {
    const fields = [{ path: 'host', title: 'Host', type: 'string', required: true }, { path: 'key', title: 'Key', type: 'secret', required: true }];
    expect(validateObject(fields, {}).map((e) => e.path)).toEqual(['host', 'key']);
    expect(validateObject(fields, { host: 'h' }, { key: 'PEM' })).toEqual([]);
    expect(validateObject(fields, { host: 'h', key: { secretRef: 'r' } }, { key: null }).map((e) => e.path)).toEqual(['key']);
  });
  it('applies defaults without overwriting', () => {
    const fields = [{ path: 'a.b', default: 1 }, { path: 'c', default: [1] }];
    expect(applyDefaults(fields, { c: [2] })).toEqual({ a: { b: 1 }, c: [2] });
  });
});

describe('ui protocol parameters', () => {
  const params = [
    { name: 'group_id', type: 'string', label: 'Group ID', required: true, default: 'NF' },
    { name: 'edge_node_id', type: 'string', roles: ['edge'] },
    { name: 'shape', type: 'enum', enum: ['a', 'b'], advanced: true },
  ];
  it('maps parameters to fields and filters by role', () => {
    const edge = fieldsFromParameters(params, 'edge');
    expect(edge.map((f) => f.path)).toEqual(['group_id', 'edge_node_id', 'shape']);
    expect(edge[0]).toMatchObject({ title: 'Group ID', required: true, default: 'NF' });
    expect(fieldsFromParameters(params, 'host').map((f) => f.path)).toEqual(['group_id', 'shape']);
    const g = groupFields(edge);
    expect(g.basic[0][1].map((f) => f.path)).toEqual(['group_id', 'edge_node_id']);
    expect(g.advanced[0][1].map((f) => f.path)).toEqual(['shape']);
  });
});
