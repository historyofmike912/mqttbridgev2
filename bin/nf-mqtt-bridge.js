#!/usr/bin/env node
'use strict';

/**
 * nf-mqtt-bridge CLI.
 *
 *   validate <file|dir>... [--json]          validate definitions; non-zero exit on failure
 *   decode --codec <type> [opts] <file|-|--hex HEX>   print the canonical tree
 *   export <id> [--flatten] [--version V]    print a definition as YAML
 *   fixtures <id|file>... [--json]           run fixtures (engine)
 *   render ...                               render a route (engine)
 */

const fs = require('fs');
const path = require('path');

const USAGE = `usage: nf-mqtt-bridge <command> [options]

commands:
  validate <file|dir>... [--json]
      Validate protocol definitions (YAML/JSON). Directories are scanned
      recursively (schema/ is skipped). Bundled and local protocols are
      loaded so that 'extends' resolves.
  decode --codec <json|text|raw|sparkplug_b> [--gzip | --compression none|gzip|auto]
         [--format protobuf|json] [--topic T] (<file> | - | --hex <hex>)
      Decode a payload and print the canonical message tree.
  export <id|file> [--flatten] [--version <range>]
      Print a definition as YAML; --flatten applies 'extends'.
  fixtures <id|file>... [--json]
      Run a definition's fixtures (implemented by the engine).
  render <args...>
      Render a route with a synthetic context (implemented by the engine).
`;

/**
 * Tiny argv parser: flags with values are listed in `valued`.
 * @param {string[]} argv
 * @param {string[]} valued
 */
function parseArgs(argv, valued = []) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-') pos.push(a);
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[name] = a.slice(eq + 1);
      else if (valued.includes(name)) flags[name] = argv[++i];
      else flags[name] = true;
    } else pos.push(a);
  }
  return { flags, pos };
}

function loadBehaviors() {
  try {
    const b = require('../lib/behaviors');
    if (!b) return undefined;
    if (b.registry) return b.registry;
    if (b.behaviors) return b.behaviors;
    if (typeof b.get === 'function') return b;
    return undefined;
  } catch {
    return undefined;
  }
}

function walk(p, out) {
  const st = fs.statSync(p);
  if (st.isFile()) {
    out.push(path.resolve(p));
    return out;
  }
  for (const name of fs.readdirSync(p).sort()) {
    if (name.startsWith('.') || name === 'node_modules' || name === 'schema') continue;
    const q = path.join(p, name);
    const s = fs.statSync(q);
    if (s.isDirectory()) walk(q, out);
    else if (/\.(ya?ml|json)$/i.test(name)) out.push(path.resolve(q));
  }
  return out;
}

function makeRegistry() {
  const { ProtocolRegistry } = require('../lib/protocol');
  return new ProtocolRegistry({ behaviors: loadBehaviors() }).loadSync();
}

function cmdValidate(argv, out) {
  const { flags, pos } = parseArgs(argv);
  if (!pos.length) {
    out.err('validate: give at least one file or directory\n');
    return 2;
  }
  const files = [];
  for (const p of pos) {
    if (!fs.existsSync(p)) {
      out.err(`validate: ${p}: no such file or directory\n`);
      return 2;
    }
    walk(p, files);
  }
  const reg = makeRegistry();
  const results = [];
  for (const f of files) {
    const entry = reg.addFile(f);
    if (!entry) continue; // not a definition
    results.push(entry);
  }
  // re-read entries: later additions may have changed earlier results (extends)
  const final = results.map((r) => reg.entries.find((e) => e.path === r.path) || r);
  let failed = 0;
  if (flags.json) {
    out.log(
      JSON.stringify(
        final.map((e) => ({ id: e.id, version: e.version, path: e.path, valid: e.valid, errors: e.errors })),
        null,
        2,
      ) + '\n',
    );
    failed = final.filter((e) => !e.valid).length;
  } else {
    for (const e of final) {
      const rel = path.relative(process.cwd(), e.path) || e.path;
      if (e.valid) {
        out.log(`ok    ${e.id}@${e.version}  ${rel}\n`);
      } else {
        failed++;
        out.log(`FAIL  ${e.id}@${e.version}  ${rel}\n`);
        for (const err of e.errors) {
          const where = err.path || '<root>';
          out.log(`      ${where}${err.line ? ` (line ${err.line})` : ''}: ${err.message}\n`);
        }
      }
    }
    out.log(`${final.length - failed}/${final.length} definitions valid\n`);
  }
  if (!final.length) {
    out.err('validate: no protocol definitions found\n');
    return 1;
  }
  return failed ? 1 : 0;
}

function readInput(pos, flags) {
  if (flags.hex) return Buffer.from(String(flags.hex).replace(/[\s:]/g, ''), 'hex');
  if (flags.base64) return Buffer.from(String(flags.base64), 'base64');
  const src = pos[0];
  if (!src) throw new Error('decode: give a file, - for stdin, --hex <hex> or --base64 <b64>');
  if (src === '-') return fs.readFileSync(0);
  return fs.readFileSync(src);
}

function cmdDecode(argv, out) {
  const { flags, pos } = parseArgs(argv, ['codec', 'compression', 'format', 'topic', 'hex', 'base64', 'encoding', 'numbers', 'nan']);
  const codecs = require('../lib/codecs');
  const spec = { type: flags.codec || 'sparkplug_b' };
  if (spec.type === 'sparkplug_b') {
    spec.compression = flags.gzip ? 'gzip' : flags.compression || 'auto';
    if (flags.format) spec.format = flags.format;
  }
  if (flags.encoding) spec.encoding = flags.encoding;
  if (flags.numbers) spec.numbers = flags.numbers;
  if (flags.nan) spec.nan = flags.nan;
  const codec = codecs.create(spec);
  const buf = readInput(pos, flags);
  const tree = codec.decode(buf, { topic: flags.topic });
  out.log(JSON.stringify(tree, null, 2) + '\n');
  return 0;
}

function cmdExport(argv, out) {
  const { flags, pos } = parseArgs(argv, ['version']);
  if (!pos[0]) {
    out.err('export: give a protocol id\n');
    return 2;
  }
  const reg = makeRegistry();
  let id = pos[0];
  if (fs.existsSync(id) && fs.statSync(id).isFile()) {
    const e = reg.addFile(id);
    if (!e) throw new Error(`${id} is not a protocol definition`);
    id = e.id;
  }
  out.log(reg.exportDefinition(id, { flatten: !!flags.flatten, version: flags.version }));
  return 0;
}

async function cmdFixtures(argv, out) {
  // Implemented by the engine: files and directories load into one registry (extends resolves),
  // then each definition's fixtures run.
  return (await require('../lib/engine/cli').fixtures(argv, out)) || 0;
}

async function cmdRender(argv, out) {
  let cli;
  try {
    cli = require('../lib/engine/cli');
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND') {
      out.err('render: not available (lib/engine/cli.js not found)\n');
      return 2;
    }
    throw e;
  }
  return (await cli.render(argv, out)) || 0;
}

/**
 * @param {string[]} argv
 * @param {{log: (s: string) => void, err: (s: string) => void}} [out]
 * @returns {Promise<number>} exit code
 */
async function main(argv, out = { log: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'validate':
        return cmdValidate(rest, out);
      case 'decode':
        return cmdDecode(rest, out);
      case 'export':
        return cmdExport(rest, out);
      case 'fixtures':
        return await cmdFixtures(rest, out);
      case 'render':
        return await cmdRender(rest, out);
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        out.log(USAGE);
        return cmd ? 0 : 2;
      default:
        out.err(`unknown command '${cmd}'\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    out.err(`${cmd}: ${e.code ? `${e.code}: ` : ''}${e.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main, parseArgs };
