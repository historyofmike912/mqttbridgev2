// admin check-draft (lib/engine/draft.js): parse, validate, run fixtures with their output, and
// report uncovered routes, all with line numbers, for the Editor tab.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const { ProtocolRegistry } = require('../../lib/protocol');
const { checkDraft } = require('../../lib/engine/draft');
const { runFixtures } = require('../../lib/engine');
const behaviors = require('../../lib/behaviors');
const admin = require('../../hooks/admin');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const registry = new ProtocolRegistry({ dirs: [path.join(ROOT, 'protocols')], behaviors }).loadSync();
const LIGHTING = fs.readFileSync(path.join(ROOT, 'protocols/examples/lighting-control.yaml'), 'utf8').replace(/\r\n/g, '\n');
const copy = LIGHTING.replace('id: lighting-control', 'id: lighting-copy');
const lineOfText = (text, needle) => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
const check = (text) => checkDraft(text, { registry, behaviors });

describe('checkDraft', () => {
  it('passes a good draft, with each fixture\'s output and line', async () => {
    const r = await check(copy);
    expect(r).toMatchObject({ ok: true, valid: true, errors: [], warnings: [], metadata: { id: 'lighting-copy', version: '1.0.0' } });
    expect(r.routes).toEqual(['edge:outbound:state', 'edge:inbound:set']);
    expect(r.fixtures.map((f) => [f.name, f.ok])).toEqual([['state-on', true], ['state-dimmer', true], ['set-on', true], ['set-object-and-release', true]]);
    expect(r.fixtures[0].line).toBe(lineOfText(copy, '- name: state-on'));
    expect(r.fixtures[0].actual.messages).toEqual([{ topic: 'lighting/hq/lc-2/zone-4-lights', payload: { state: 1, ts: '2024-10-08T15:06:40.000Z' }, qos: 1, retain: true, valid: true, bytes: 43 }]);
    expect(r.fixtures[2].actual).toMatchObject({ matched: ['set'], writes: [{ uuid: '00000000-0000-4000-8000-0000000000e1', value: 1 }] });
    expect(JSON.parse(JSON.stringify(r))).toEqual(r); // plain JSON for the hook
  });

  it('points a template error at its line', async () => {
    const text = copy.replace('"{{ $stateOut(points[0].value) }}"', '"{{ $stateOut(points[0].value }}"');
    const r = await check(text);
    expect(r.ok).toBe(false);
    expect(r.valid).toBe(false);
    expect(r.errors).toEqual([expect.objectContaining({ path: 'roles.edge.outbound[0].payload.state', line: lineOfText(text, 'state: "{{ $stateOut') })]);
    expect(r.fixtures).toEqual([]);
  });

  it('reports YAML syntax errors with a line', async () => {
    const r = await check('apiVersion: nf.mqtt/v1\nroles: [1,\n x');
    expect(r.errors[0]).toMatchObject({ line: 3 });
    expect((await check('')).errors[0].message).toMatch(/empty/);
    expect((await check('- a\n- b')).errors[0].message).toMatch(/mapping/);
  });

  it('reports a failing fixture with its diff, and routes without a fixture', async () => {
    const text = copy.replace('payload: {state: 75}', 'payload: {state: 76}').replace(/ {2}- name: set-on[\s\S]*$/, '');
    const r = await check(text);
    expect(r).toMatchObject({ ok: false, valid: true });
    const dimmer = r.fixtures.find((f) => f.name === 'state-dimmer');
    expect(dimmer).toMatchObject({ ok: false, diff: ['payload.state: expected 76, got 75'] });
    expect(dimmer.actual.messages[0].payload).toMatchObject({ state: 75 });
    expect(r.warnings).toEqual([{ path: 'roles.edge.inbound', message: 'route set (edge inbound) has no fixture', line: lineOfText(text, '- name: set') }]);
  });

  it('warns when saving would replace a library protocol', async () => {
    const r = await check(LIGHTING);
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([expect.objectContaining({ path: 'metadata.version', code: 'W_SHADOWS_LIBRARY', message: expect.stringMatching(/is an example protocol/), line: lineOfText(LIGHTING, 'id: lighting-control') })]);
  });

  it('resolves extends from the library', async () => {
    const text = [
      'apiVersion: nf.mqtt/v1', 'kind: ProtocolDefinition',
      'metadata: {id: lc-variant, name: LC variant, version: 1.0.0}',
      'extends: lighting-control',
      'parameters:', '  - {name: prefix, default: lights}',
      'fixtures:',
      '  - name: state', '    role: edge', '    route: state',
      '    context: {group: {device: d1}, points: [{externalName: z1, value: false, ts: 1728400000000}], now: 1728400000000}',
      '    expect: {topic: lights/site/d1/z1, payload: {state: 0}}',
    ].join('\n');
    const r = await check(text);
    expect(r.valid).toBe(true);
    // the base's fixtures are inherited; they still expect the base's topic prefix
    const mine = r.fixtures.find((f) => f.name === 'state');
    expect(mine).toMatchObject({ ok: true, line: 8 });
    expect(mine.inherited).toBeUndefined();
    const inherited = r.fixtures.find((f) => f.name === 'state-on');
    expect(inherited).toMatchObject({ ok: false, inherited: true, diff: [expect.stringMatching(/got "lights\/hq/)] });
    expect(inherited.line).toBeUndefined();
    expect(r.warnings).toEqual([]); // the inherited set-on covers the set route
  });
});

describe('runFixtures withActual', () => {
  it('is off by default', async () => {
    const e = registry.find('lighting-control');
    const [r] = await runFixtures(e.compiled, { behaviors, only: ['state-on'] });
    expect(r.actual).toBeUndefined();
  });
});

describe('admin check-draft', () => {
  it('runs in the hook and returns JSON', async () => {
    const res = await admin({ args: { action: 'check-draft', json: JSON.stringify({ content: copy }) } });
    expect(res.result).toBe('success');
    expect(JSON.parse(res.message)).toMatchObject({ ok: true, valid: true });
    const missing = await admin({ args: { action: 'check-draft' } });
    expect(missing.result).toBe('error');
  });
});
