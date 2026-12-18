/**
 * Protocol conformance (docs/protocol-format.md §11, PLAN §10):
 * every protocols/**\/*.yaml|json definition (schema/ excluded)
 *   - is schema-valid and compiles (templates, patterns, behaviors),
 *   - has fixtures, and all of them pass,
 *   - covers every route with at least one fixture.
 * Uncovered routes fail for bundled protocols (protocols/*.yaml) and are reported as warnings
 * for examples (protocols/examples/*).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ProtocolRegistry } = require('../../lib/protocol');
const { runFixtures } = require('../../lib/engine');
const { routesOf, coveredBy } = require('../../lib/engine/coverage');
const behaviors = require('../../lib/behaviors');

const PROTOCOLS = path.resolve(__dirname, '../../protocols');
const SKIP = new Set(['schema', 'node_modules']);

/** @returns {{file: string, kind: 'bundled'|'example'}[]} */
function definitionFiles(dir = PROTOCOLS, out = []) {
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith('.') || SKIP.has(name)) continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) definitionFiles(p, out);
    else if (/\.(ya?ml|json)$/i.test(name) && name !== 'README.md') {
      const rel = path.relative(PROTOCOLS, p);
      out.push({ file: p, kind: rel.split(path.sep).length > 1 ? 'example' : 'bundled' });
    }
  }
  return out;
}

const files = definitionFiles();
// One registry with everything bundled loaded, so `extends` resolves for examples.
const registry = new ProtocolRegistry({ behaviors }).loadSync();

describe('protocol conformance', () => {
  it('finds protocol definitions', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const { file, kind } of files) {
    const rel = path.relative(path.dirname(PROTOCOLS), file);
    describe(rel, () => {
      const entry = registry.addFile(file, kind === 'bundled' ? 'bundled' : 'local');

      it('is a protocol definition that validates and compiles', () => {
        expect(entry, `${rel} is not recognised as a protocol definition`).toBeTruthy();
        const errs = (entry.errors || []).map((e) => `${e.path || '<root>'}${e.line ? ` (line ${e.line})` : ''}: ${e.message}`);
        expect(errs, `${rel} validation errors`).toEqual([]);
        expect(entry.valid).toBe(true);
      });

      it('has fixtures, and all of them pass', async () => {
        if (!entry || !entry.valid) return expect.fail(`${rel} is invalid; see the validation test`);
        const fixtures = entry.compiled.fixtures || [];
        expect(fixtures.length, `${rel} has no fixtures`).toBeGreaterThan(0);
        const results = await runFixtures(entry.compiled, { behaviors });
        const failed = results.filter((r) => !r.ok).map((r) => `${r.name}: ${[...(r.errors || []), ...(r.diff || [])].join(' | ')}`);
        expect(failed, `${rel} failing fixtures`).toEqual([]);
      });

      it(`covers every route with a fixture${kind === 'example' ? ' (warning only for examples)' : ''}`, async () => {
        if (!entry || !entry.valid) return expect.fail(`${rel} is invalid; see the validation test`);
        const all = routesOf(entry.compiled);
        const covered = new Set();
        for (const fx of entry.compiled.fixtures || []) for (const r of await coveredBy(entry.compiled, fx)) covered.add(r);
        const uncovered = all.filter((r) => !covered.has(r));
        if (kind === 'example') {
          // eslint-disable-next-line no-console
          if (uncovered.length) console.warn(`[conformance] ${rel}: routes without a fixture: ${uncovered.join(', ')}`);
          return;
        }
        expect(uncovered, `${rel}: routes without a fixture`).toEqual([]);
      });
    });
  }
});
