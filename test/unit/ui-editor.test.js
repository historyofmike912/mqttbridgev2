// Editor tab helpers (static/js/lib/editor.mjs): text edits, check results, save rules. The blank
// draft and a renamed library copy must pass the real check-draft.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  BLANK_DRAFT, copyId, draftFileName, indentLines, lineAt, lineMarks, newLineIndent, offsetOfLine, outputSections, problemsOf, renameCopy,
  saveBlocker, summarize,
} from '../../static/js/lib/editor.mjs';

const require = createRequire(import.meta.url);
const { ProtocolRegistry } = require('../../lib/protocol');
const { checkDraft } = require('../../lib/engine/draft');
const behaviors = require('../../lib/behaviors');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const registry = new ProtocolRegistry({ dirs: [path.join(ROOT, 'protocols')], behaviors }).loadSync();
const check = (text) => checkDraft(text, { registry, behaviors });

describe('text helpers', () => {
  const text = 'a: 1\nb:\n  c: 2\nd: 3';

  it('converts between lines and offsets', () => {
    expect(offsetOfLine(text, 1)).toBe(0);
    expect(offsetOfLine(text, 3)).toBe(8);
    expect(offsetOfLine(text, 99)).toBe(text.length);
    expect(lineAt(text, 0)).toBe(1);
    expect(lineAt(text, 8)).toBe(3);
  });

  it('indents and unindents the selected lines', () => {
    const r = indentLines(text, 0, 7); // lines 1-2
    expect(r.text).toBe('  a: 1\n  b:\n  c: 2\nd: 3');
    expect([r.start, r.end]).toEqual([2, 11]);
    const back = indentLines(r.text, r.start, r.end, true);
    expect(back.text).toBe(text);
    expect(indentLines('x\n y', 0, 4, true).text).toBe('x\ny');
  });

  it('keeps indentation on Enter, and indents after a key that opens a block', () => {
    expect(newLineIndent('    topic: x')).toBe('    ');
    expect(newLineIndent('  payload:')).toBe('    ');
    expect(newLineIndent('  payload:  # comment')).toBe('    ');
    expect(newLineIndent('  - name: a')).toBe('    ');
    expect(newLineIndent('  - context:')).toBe('      ');
    expect(newLineIndent('    body: |')).toBe('      ');
    expect(newLineIndent('x')).toBe('');
  });
});

describe('library copies', () => {
  it('renames the metadata id only', () => {
    const t = 'apiVersion: nf.mqtt/v1\nmetadata:\n  id: hvac  # the id\n  name: HVAC\nroles:\n  edge:\n    id: hvac\n';
    expect(renameCopy(t, 'hvac-custom')).toBe(t.replace('  id: hvac  #', '  id: hvac-custom  #'));
    expect(renameCopy('metadata: {id: hvac, name: H}\n', 'x')).toBe('metadata: {id: x, name: H}\n');
    expect(renameCopy('kind: x\n', 'y')).toBe('kind: x\n');
  });

  it('picks a free id', () => {
    expect(copyId('hvac')).toBe('hvac-custom');
    expect(copyId('hvac', ['hvac-custom', 'hvac-custom-2'])).toBe('hvac-custom-3');
  });

  it('a renamed example passes the real check and can be saved', async () => {
    const text = fs.readFileSync(path.join(ROOT, 'protocols/examples/hvac.yaml'), 'utf8').replace(/\r\n/g, '\n');
    const before = await check(text);
    expect(saveBlocker(before)).toMatch(/library protocol/);
    const r = await check(renameCopy(text, copyId('hvac')));
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
    expect(saveBlocker(r)).toBeNull();
    expect(draftFileName(r.metadata)).toBe('hvac-custom-1.0.0.yaml');
  });

  it('the blank draft is valid and its fixture passes', async () => {
    const r = await check(BLANK_DRAFT);
    expect(r).toMatchObject({ ok: true, valid: true, errors: [], warnings: [] });
    expect(r.fixtures.map((f) => [f.name, f.ok])).toEqual([['telemetry', true]]);
  });
});

describe('check results', () => {
  const result = {
    valid: true,
    metadata: { id: 'x', version: '1.0.0' },
    errors: [],
    warnings: [{ path: 'roles.edge.inbound', message: 'route set has no fixture', line: 9 }],
    fixtures: [
      { name: 'a', ok: true, line: 20, actual: { messages: [{ topic: 't/1', payload: { v: 1 }, qos: 1, retain: true, valid: true, bytes: 7 }] } },
      { name: 'b', ok: false, line: 30, diff: ['payload.v: expected 2, got 1'], errors: [], actual: { matched: ['set'], writes: [{ uuid: 'u', value: 1 }] } },
    ],
  };

  it('lists problems: errors, failing fixtures, then warnings', () => {
    expect(problemsOf(result)).toEqual([
      { level: 'fail', fixture: 'b', message: 'fixture b fails: payload.v: expected 2, got 1', line: 30 },
      { level: 'warn', path: 'roles.edge.inbound', message: 'route set has no fixture', line: 9, code: undefined },
    ]);
    expect([...lineMarks(result)]).toEqual([[30, 'fail'], [9, 'warn']]);
    expect(lineMarks({ errors: [{ message: 'e', line: 9 }], warnings: [{ message: 'w', line: 9 }] }).get(9)).toBe('error');
  });

  it('summarizes for the toolbar', () => {
    expect(summarize(null).level).toBe('muted');
    expect(summarize({ errors: [{}, {}] })).toEqual({ level: 'error', text: '2 errors' });
    expect(summarize(result)).toEqual({ level: 'error', text: 'Valid · 1/2 fixtures pass' });
    expect(summarize({ ...result, fixtures: [result.fixtures[0]] })).toEqual({ level: 'warn', text: 'Valid · 1/1 fixtures pass · 1 warning' });
    expect(summarize({ ...result, warnings: [], fixtures: [result.fixtures[0]] })).toEqual({ level: 'ok', text: 'Valid · 1/1 fixtures pass' });
  });

  it('decides when saving is allowed', () => {
    expect(saveBlocker(null)).toMatch(/Wait/);
    expect(saveBlocker({ errors: [{ message: 'x' }] })).toMatch(/Fix the errors/);
    expect(saveBlocker({ errors: [], metadata: { id: 'Bad Id', version: '1' } })).toMatch(/metadata.id/);
    expect(saveBlocker({ errors: [], metadata: { id: 'x', version: '1' }, warnings: [{ code: 'W_SHADOWS_LIBRARY' }] })).toMatch(/library protocol/);
    expect(saveBlocker(result)).toBeNull(); // failing fixtures ask for confirmation instead
  });

  it('describes what a fixture produced', () => {
    expect(outputSections(result.fixtures[0].actual)).toEqual([{ kind: 'message', title: 't/1', meta: ['QoS 1', 'retained', '7 B'], body: { v: 1 }, issues: [] }]);
    expect(outputSections(result.fixtures[1].actual).map((x) => x.title)).toEqual(['matched set', '1 NF write']);
    expect(outputSections(undefined)).toEqual([]);
  });
});
