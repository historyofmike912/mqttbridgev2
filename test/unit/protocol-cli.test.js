import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import YAML from 'yaml';
import { minimalDef } from './protocol-helpers.js';

const require = createRequire(import.meta.url);
const { main } = require('../../bin/nf-mqtt-bridge.js');
const codecs = require('../../lib/codecs');
const vectors = require('./codecs-sparkplug-go-vectors.json');

async function run(...argv) {
  let out = '';
  let err = '';
  const code = await main(argv, { log: (s) => (out += s), err: (s) => (err += s) });
  return { code, out, err };
}

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nfcli-'));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('nf-mqtt-bridge CLI', () => {
  it('validate: ok file exits 0', async () => {
    const r = await run('validate', path.resolve(__dirname, '../../protocols/examples/minimal.yaml'));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/ok {4}minimal@1\.0\.0/);
  });

  it('validate: bad file prints paths and line numbers, exits 1', async () => {
    const d = minimalDef({ metadata: { id: 'cli-bad', name: 'Bad', version: '1.0.0' } });
    d.roles.edge.outbound[0].qos = 5;
    fs.writeFileSync(path.join(tmp, 'bad.yaml'), YAML.stringify(d));
    fs.writeFileSync(path.join(tmp, 'good.json'), JSON.stringify(minimalDef({ metadata: { id: 'cli-good', name: 'G', version: '1.0.0' } })));
    const r = await run('validate', tmp);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL {2}cli-bad@1\.0\.0/);
    expect(r.out).toMatch(/roles\.edge\.outbound\[0\]\.qos \(line \d+\): must be one of: 0, 1, 2/);
    expect(r.out).toMatch(/ok {4}cli-good/);
    expect(r.out).toMatch(/1\/2 definitions valid/);
    const j = await run('validate', '--json', tmp);
    const parsed = JSON.parse(j.out);
    expect(parsed.find((e) => e.id === 'cli-bad').errors[0].path).toBe('roles.edge.outbound[0].qos');
  });

  it('validate: resolves extends across files given together', async () => {
    fs.writeFileSync(path.join(tmp, 'a.yaml'), YAML.stringify(minimalDef({ metadata: { id: 'cli-base', name: 'B', version: '1.0.0' } })));
    fs.writeFileSync(path.join(tmp, 'b.yaml'), YAML.stringify({ extends: 'cli-base', metadata: { id: 'cli-kid', name: 'K', version: '1.0.0' } }));
    const r = await run('validate', tmp);
    expect(r.code).toBe(0);
  });

  it('validate: usage errors', async () => {
    expect((await run('validate')).code).toBe(2);
    expect((await run('validate', path.join(tmp, 'missing'))).code).toBe(2);
    expect((await run('validate', tmp)).code).toBe(1); // empty dir: nothing found
  });

  it('decode: sparkplug hex, file, gzip, json format', async () => {
    const r = await run('decode', '--codec', 'sparkplug_b', '--hex', vectors.proto_hex);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).metrics[0].name).toBe('AHU-1/SAT');

    const gz = codecs.create({ type: 'sparkplug_b', compression: 'gzip' }).encode({ seq: 9, metrics: [] });
    const f = path.join(tmp, 'p.bin');
    fs.writeFileSync(f, gz);
    expect(JSON.parse((await run('decode', '--gzip', f)).out).seq).toBe(9);
    expect(JSON.parse((await run('decode', f)).out).seq).toBe(9); // auto by default

    const jf = path.join(tmp, 'p.json');
    fs.writeFileSync(jf, vectors.json);
    expect(JSON.parse((await run('decode', '--format', 'json', jf)).out).seq).toBe(3);
    expect(JSON.parse((await run('decode', '--codec', 'json', jf)).out).seq).toBe('3');
    const bad = await run('decode', '--hex', 'ffffff');
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/E_DECODE/);
  });

  it('export: by file, raw and flattened', async () => {
    const f = path.resolve(__dirname, '../../protocols/examples/minimal.yaml');
    const r = await run('export', f, '--flatten');
    expect(r.code).toBe(0);
    expect(YAML.parse(r.out).metadata.id).toBe('minimal');
    expect((await run('export', 'no-such-protocol')).err).toMatch(/not found/);
  });

  it('help and unknown commands', async () => {
    expect((await run('help')).out).toMatch(/usage/);
    expect((await run('bogus')).code).toBe(2);
  });
});
