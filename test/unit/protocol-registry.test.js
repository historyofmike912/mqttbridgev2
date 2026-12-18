import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import YAML from 'yaml';
import { minimalDef, clone } from './protocol-helpers.js';

const require = createRequire(import.meta.url);
const P = require('../../lib/protocol');
const { ProtocolRegistry, validateDefinition, exportDefinition, semver } = P;

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nfproto-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (dir, name, obj) => {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof obj === 'string' ? obj : name.endsWith('.json') ? JSON.stringify(obj) : YAML.stringify(obj));
  return p;
};

describe('ProtocolRegistry loading', () => {
  it('loads YAML and JSON from dirs, lists them with source and validity', async () => {
    const bundled = path.join(tmp, 'protocols');
    const local = path.join(tmp, 'local', 'protocols');
    write(bundled, 'a.yaml', minimalDef({ metadata: { id: 'a', name: 'A', version: '1.0.0' } }));
    write(bundled, 'b.json', minimalDef({ metadata: { id: 'b', name: 'B', version: '1.2.0' } }));
    write(path.join(bundled, 'schema'), 'x.json', { $schema: 'x' }); // skipped dir
    write(path.join(bundled, 'sub'), 'c.yaml', minimalDef({ metadata: { id: 'c', name: 'C', version: '0.1.0' } }));
    write(bundled, 'notes.yaml', { hello: 'world' }); // not a definition: ignored
    write(local, 'a2.yaml', minimalDef({ metadata: { id: 'a', name: 'A local', version: '1.1.0' } }));
    const reg = await new ProtocolRegistry({ dirs: [bundled, local] }).load();
    const list = reg.list();
    expect(list.map((e) => `${e.id}@${e.version}:${e.source}:${e.valid}`).sort()).toEqual([
      'a@1.0.0:bundled:true',
      'a@1.1.0:local:true',
      'b@1.2.0:bundled:true',
      'c@0.1.0:bundled:true',
    ]);
    expect(reg.get('a').version).toBe('1.1.0');
    expect(reg.get('a', '1.0.0').version).toBe('1.0.0');
    expect(reg.get('a', '~1.0').version).toBe('1.0.0');
    expect(reg.get('b', '^1').definition.metadata.name).toBe('B');
    expect(() => reg.get('b', '^2')).toThrow(expect.objectContaining({ code: 'E_NOT_FOUND' }));
    expect(() => reg.get('zzz')).toThrow(/not found/);
  });

  it('loadSync matches load; missing dirs are fine', () => {
    write(tmp, 'a.yaml', minimalDef());
    const reg = new ProtocolRegistry({ dirs: [tmp, path.join(tmp, 'nope')] }).loadSync();
    expect(reg.list()).toHaveLength(1);
    expect(reg.get('mini').id).toBe('mini');
  });

  it('reports parse errors, schema errors with line numbers, and get() throws E_INVALID', async () => {
    write(tmp, 'broken.yaml', 'apiVersion: nf.mqtt/v1\nkind: [\n');
    const bad = minimalDef({ metadata: { id: 'bad', name: 'Bad', version: '1.0.0' } });
    bad.roles.edge.outbound[0].qos = 7;
    write(tmp, 'bad.yaml', bad);
    const reg = await new ProtocolRegistry({ dirs: [tmp] }).load();
    const broken = reg.list().find((e) => e.id === 'broken');
    expect(broken.valid).toBe(false);
    expect(broken.errors[0].message).toMatch(/invalid YAML/);
    const b = reg.list().find((e) => e.id === 'bad');
    expect(b.errors).toEqual([expect.objectContaining({ path: 'roles.edge.outbound[0].qos', message: 'must be one of: 0, 1, 2' })]);
    expect(b.errors[0].line).toBeGreaterThan(1);
    expect(() => reg.get('bad')).toThrow(expect.objectContaining({ code: 'E_INVALID' }));
  });

  it('flags duplicate id@version in one source', async () => {
    write(tmp, 'x1.yaml', minimalDef());
    write(tmp, 'x2.yaml', minimalDef());
    const reg = await new ProtocolRegistry({ dirs: [tmp] }).load();
    expect(reg.list().filter((e) => !e.valid)).toHaveLength(1);
    expect(reg.list().find((e) => !e.valid).errors[0].code).toBe('E_DUPLICATE');
  });
});

describe('extends', () => {
  const base = () => minimalDef({ metadata: { id: 'base', name: 'Base', version: '1.0.0', description: 'b' } });

  it('resolves a chain base <- mid <- leaf with name-keyed merges', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add(base());
    reg.add({
      extends: 'base',
      metadata: { id: 'mid', name: 'Mid', version: '1.0.0' },
      parameters: [{ name: 'prefix', default: 'mid' }, { name: 'extra', type: 'integer', default: 3 }],
      roles: { edge: { outbound: [{ name: 'values', qos: 1 }, { name: 'hb', trigger: 'heartbeat', topic: 'x/hb', payload: { ok: true } }] } },
    });
    const leaf = reg.add({
      extends: 'mid',
      metadata: { id: 'leaf', name: 'Leaf', version: '1.0.0' },
      roles: { host: { $replace: true, inbound: [] }, edge: { outbound: [{ name: 'hb', $remove: true }] } },
      fixtures: [],
    });
    expect(leaf.errors).toEqual([]);
    expect(leaf.valid).toBe(true);
    const def = leaf.resolved;
    expect(def.metadata).toEqual({ id: 'leaf', name: 'Leaf', version: '1.0.0', extends: ['mid', 'base'] });
    expect(def.parameters.map((p) => [p.name, p.default])).toEqual([['prefix', 'mid'], ['extra', 3]]);
    expect(def.roles.edge.outbound.map((r) => r.name)).toEqual(['values']);
    expect(def.roles.edge.outbound[0]).toMatchObject({ qos: 1, topic: '{{ params.prefix }}/{{ group.device }}/values' });
    expect(def.roles.host).toEqual({ inbound: [] });
    expect(reg.list().find((e) => e.id === 'leaf').extends).toEqual(['mid', 'base']);
  });

  it('detects cycles (including self) with E_EXTENDS_CYCLE', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add({ ...minimalDef({ metadata: { id: 'x', name: 'X', version: '1.0.0' } }), extends: 'y' });
    reg.add({ extends: 'z', metadata: { id: 'y', name: 'Y', version: '1.0.0' } });
    reg.add({ extends: 'x', metadata: { id: 'z', name: 'Z', version: '1.0.0' } });
    const self = reg.add({ ...minimalDef({ metadata: { id: 's', name: 'S', version: '1.0.0' } }), extends: 's' });
    for (const e of reg.list()) {
      expect(e.valid).toBe(false);
      expect(e.errors[0]).toMatchObject({ path: 'extends', code: 'E_EXTENDS_CYCLE' });
    }
    expect(reg.list().find((e) => e.id === 'x').errors[0].message).toBe('extends cycle: x -> y -> z -> x');
    expect(self.errors[0].message).toBe('extends cycle: s -> s');
  });

  it('missing base and version-pinned base', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add(base());
    reg.add({ ...base(), metadata: { id: 'base', name: 'Base2', version: '2.0.0' }, parameters: [{ name: 'prefix', type: 'string', default: 'v2' }] });
    const m = reg.add({ extends: 'nope', metadata: { id: 'm', name: 'M', version: '1.0.0' } });
    expect(m.errors[0]).toMatchObject({ path: 'extends', code: 'E_EXTENDS_MISSING' });
    const latest = reg.add({ extends: 'base', metadata: { id: 'l', name: 'L', version: '1.0.0' } });
    expect(latest.resolved.parameters[0].default).toBe('v2');
    const pinned = reg.add({ extends: 'base@^1', metadata: { id: 'p', name: 'P', version: '1.0.0' } });
    expect(pinned.resolved.parameters[0].default).toBe('nf');
  });

  it('a child is validated after merging (schema error paths refer to the merged doc)', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add(base());
    const c = reg.add({ extends: 'base', metadata: { id: 'c', name: 'C', version: '1.0.0' }, roles: { edge: { outbound: [{ name: 'values', retain: 'yes' }] } } });
    expect(c.errors).toEqual([expect.objectContaining({ path: 'roles.edge.outbound[0].retain', message: 'must be boolean' })]);
  });

  it('a child missing metadata fails (metadata is never inherited)', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add(base());
    const r = reg.check({ extends: 'base' });
    expect(r.valid).toBe(false);
    expect(r.errors.map((e) => e.path)).toEqual(expect.arrayContaining(['metadata.id', 'metadata.name', 'metadata.version']));
  });

  it('resolve() works for integration overrides; check() compiles without adding', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add(base());
    const merged = P.deepMerge(reg.get('base').definition, { roles: { edge: { outbound: [{ name: 'values', qos: 2 }] } } });
    const r = reg.check(merged);
    expect(r.valid).toBe(true);
    expect(r.compiled.roles.edge.outbound.values.qos).toBe(2);
    expect(reg.list()).toHaveLength(1);
  });
});

describe('validateDefinition', () => {
  it('returns schema errors and compile errors with paths', () => {
    expect(validateDefinition(minimalDef())).toEqual({ valid: true, errors: [] });
    const d = minimalDef();
    d.roles.edge.outbound[0].payload = { x: '{{ (( }}' };
    const r = validateDefinition(d);
    expect(r.valid).toBe(false);
    expect(r.errors[0].path).toMatch(/^roles\.edge\.outbound\[0\]\.payload/);
    expect(r.errors[0].code).toBe('E_TEMPLATE');
  });

  it('resolves extends against a supplied registry', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add(minimalDef({ metadata: { id: 'base', name: 'B', version: '1.0.0' } }));
    expect(validateDefinition({ extends: 'base', metadata: { id: 'k', name: 'K', version: '1.0.0' } }, { registry: reg }).valid).toBe(true);
    expect(validateDefinition({ extends: 'nope-xyz', metadata: { id: 'k', name: 'K', version: '1.0.0' } }, { registry: reg }).errors[0].code).toBe('E_EXTENDS_MISSING');
  });

  it('validates behavior options when a behaviors registry is supplied', () => {
    const behaviors = {
      sequence: { name: 'sequence', roles: ['edge'], optionsSchema: { type: 'object', properties: { max: { type: 'integer' } }, additionalProperties: false } },
    };
    const d = minimalDef();
    d.roles.edge.behaviors = { sequence: { max: 'x' }, nope: {} };
    d.roles.host.behaviors = { sequence: true };
    const r = validateDefinition(d, { behaviors });
    expect(r.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'roles.edge.behaviors.sequence.max', message: 'must be integer', code: 'E_BEHAVIOR' }),
        expect.objectContaining({ path: 'roles.edge.behaviors.nope', message: "unknown behavior 'nope'" }),
        expect.objectContaining({ path: 'roles.host.behaviors.sequence', message: "behavior 'sequence' does not support the host role" }),
      ]),
    );
    // without a registry, behaviors are not checked
    expect(validateDefinition(d).valid).toBe(true);
    // Map form
    d.roles.edge.behaviors = { sequence: { max: 3 } };
    delete d.roles.host.behaviors;
    expect(validateDefinition(d, { behaviors: new Map(Object.entries(behaviors)) }).valid).toBe(true);
  });
});

describe('exportDefinition', () => {
  it('exports raw or flattened YAML', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    reg.add(minimalDef({ metadata: { id: 'base', name: 'B', version: '1.0.0' } }));
    reg.add({ extends: 'base', metadata: { id: 'kid', name: 'Kid', version: '1.0.0' }, parameters: [{ name: 'prefix', default: 'k' }] });
    const raw = YAML.parse(reg.exportDefinition('kid'));
    expect(raw.extends).toBe('base');
    expect(raw.roles).toBeUndefined();
    const flat = YAML.parse(exportDefinition('kid', { flatten: true, registry: reg }));
    expect(flat.extends).toBeUndefined();
    expect(flat.metadata.extends).toEqual(['base']);
    expect(flat.parameters[0].default).toBe('k');
    expect(validateDefinition(flat).valid).toBe(true);
    expect(() => reg.exportDefinition('zz')).toThrow(/not found/);
  });
});

describe('bundled example', () => {
  it('protocols/examples/minimal.yaml is valid', () => {
    const reg = new ProtocolRegistry({ dirs: [] });
    const e = reg.addFile(path.resolve(__dirname, '../../protocols/examples/minimal.yaml'));
    expect(e.errors).toEqual([]);
    expect(e.valid).toBe(true);
  });
});

describe('semver', () => {
  it('ranges', () => {
    const s = semver.satisfies;
    expect(s('1.2.3', '^1')).toBe(true);
    expect(s('2.0.0', '^1')).toBe(false);
    expect(s('1.2.3', '~1.2')).toBe(true);
    expect(s('1.3.0', '~1.2')).toBe(false);
    expect(s('0.2.5', '^0.2')).toBe(true);
    expect(s('0.3.0', '^0.2')).toBe(false);
    expect(s('1.2.3', '1.x')).toBe(true);
    expect(s('1.2.3', '>=1.2.0 <2')).toBe(true);
    expect(s('1.2.3', '1.2.3')).toBe(true);
    expect(s('1.2.3', '*')).toBe(true);
    expect(s('1.0.0-rc.1', '1.0.0')).toBe(false);
    expect(semver.compare('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(semver.compare('1.10.0', '1.9.0')).toBe(1);
  });
});

void clone;
