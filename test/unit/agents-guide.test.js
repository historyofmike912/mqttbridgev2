// protocols/AGENTS.md teaches agents to write protocols. Its complete example must stay a valid
// protocol whose fixtures pass, and the files it links to must exist, so the guide cannot rot.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const YAML = require('yaml');
const { ProtocolRegistry } = require('../../lib/protocol');
const { runFixtures } = require('../../lib/engine');
const behaviors = require('../../lib/behaviors');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GUIDE = path.join(ROOT, 'protocols', 'AGENTS.md');
const text = fs.readFileSync(GUIDE, 'utf8').replace(/\r\n/g, '\n');

describe('protocols/AGENTS.md', () => {
  it('its complete example is a valid protocol and its fixtures pass', async () => {
    const blocks = [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => b.startsWith('apiVersion: nf.mqtt/v1'));
    expect(blocks.length).toBe(1);
    const def = YAML.parse(blocks[0]);
    const registry = new ProtocolRegistry({ dirs: [path.join(ROOT, 'protocols')], behaviors }).loadSync();
    const checked = registry.check(def);
    expect(checked.errors).toEqual([]);
    const results = await runFixtures(checked.compiled);
    expect(results.map((r) => r.name)).toEqual(['telemetry', 'cmd']);
    for (const r of results) expect(r, JSON.stringify([r.diff, r.errors])).toMatchObject({ ok: true });
  });

  it('every relative link and every protocols/ file it names exists', () => {
    const links = [...text.matchAll(/\]\((\.\.?\/[^)#\s]+)/g)].map((m) => m[1]);
    const named = [...text.matchAll(/`((?:examples|\.\.\/docs)\/[\w./-]+\.(?:yaml|md))`/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const rel of [...links, ...named]) {
      expect(fs.existsSync(path.resolve(path.dirname(GUIDE), rel)), rel).toBe(true);
    }
  });
});
