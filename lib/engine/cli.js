'use strict';
/**
 * Engine-side CLI subcommands, lazy-required by bin/nf-mqtt-bridge.js:
 *
 *   render <protocol|file> --route <name> [--context ctx.json] [--role edge|host]
 *          [--params '{"k":"v"}' | --params params.json] [--inbound msg.json]
 *       Render an outbound route offline with a synthetic context (same shape as a fixture's
 *       `context`), or dry-run an inbound message ({topic, payload|payload_b64}). Prints JSON.
 *   fixtures <protocol|file|dir>...
 *       Run fixtures; exit 1 on any failure.
 *
 * Both take (argv, out) where out = {log(s), err(s)} and resolve to an exit code.
 */
const fs = require('fs');
const path = require('path');
const { Integration } = require('./integration');
const { normalizeView } = require('./exporter');
const { runFixtures, fixtureClock } = require('./fixtures');
const { resolveDeps } = require('./deps');


const DEFAULT_OUT = { log: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };

/** @param {string[]} argv @param {string[]} valued */
function parseArgs(argv, valued) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[name] = a.slice(eq + 1);
      else if (valued.includes(name)) flags[name] = argv[++i];
      else flags[name] = true;
    } else pos.push(a);
  }
  return { flags, pos };
}

/** JSON from an inline string or a file path. @param {string|undefined} v */
function jsonArg(v) {
  if (v === undefined || v === true) return undefined;
  const s = String(v).trim();
  if (s.startsWith('{') || s.startsWith('[')) return JSON.parse(s);
  const txt = fs.readFileSync(s, 'utf8');
  if (/\.ya?ml$/i.test(s)) return require('yaml').parse(txt);
  return JSON.parse(txt);
}

/** @param {any} deps */
function makeRegistry(deps) {
  const { ProtocolRegistry } = deps.protocol;
  let behaviors;
  try { behaviors = deps.behaviors; } catch { behaviors = undefined; }
  const reg = new ProtocolRegistry({ behaviors });
  if (typeof reg.loadSync === 'function') reg.loadSync();
  return reg;
}

/**
 * @param {any} reg @param {string} target id or file
 * @returns {any} CompiledProtocol
 */
function loadProtocol(reg, target) {
  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    const e = reg.addFile(path.resolve(target));
    if (!e || !e.valid) {
      const first = e && e.errors && e.errors[0];
      throw new Error(`${target}: definition invalid${first ? ` (${first.path || '<root>'}: ${first.message})` : ''}`);
    }
    return e.compiled;
  }
  return reg.get(target);
}

/**
 * @param {string[]} argv @param {{log: Function, err: Function}} [out] @param {{deps?: any, registry?: any}} [opts]
 * @returns {Promise<number>}
 */
async function render(argv, out = DEFAULT_OUT, opts = {}) {
  const { flags, pos } = parseArgs(argv, ['route', 'context', 'role', 'params', 'inbound', 'device']);
  if (!pos.length) {
    out.err('usage: render <protocol|file> --route <name> [--context ctx.json] [--role edge|host] [--params json] [--inbound msg.json]\n');
    return 2;
  }
  const deps = resolveDeps(opts.deps || {});
  const reg = opts.registry || makeRegistry(deps);
  const compiled = loadProtocol(reg, pos[0]);
  const def = compiled.definition || compiled;
  const context = jsonArg(flags.context) || {};
  const inbound = jsonArg(flags.inbound);
  const role = flags.role || (inbound ? (def.roles.host ? 'host' : 'edge') : def.roles.edge ? 'edge' : 'host');
  const now = Number(context.now || Date.now());
  const clock = fixtureClock(now);
  const nf = deps.nfFake.create({ clock });
  const integ = new Integration({
    config: { id: 'cli', name: 'cli', role, params: jsonArg(flags.params) || {}, mapping: context.mapping, validate: 'warn' },
    protocol: compiled,
    nf,
    clock,
    deps,
    offline: true,
  });
  await integ.start();
  try {
    let result;
    if (inbound) {
      result = await integ.preview({ inbound, route: flags.route });
      delete result.publishes;
    } else {
      const routeName = flags.route || (integ.compiled.outbound[0] && integ.compiled.outbound[0].name);
      if (!routeName) throw new Error('protocol role has no outbound routes');
      const route = integ.exporter.route(routeName);
      const points = (context.points || []).map((p, i) => normalizeView(Object.assign({ uuid: `cli-point-${i}`, name: p.externalName || `p${i}` }, p)));
      const group = Object.assign({ key: (context.group && (context.group.key ?? context.group.device)) ?? '', asset: {} }, context.group || {});
      const msgs = await integ.exporter.render(route, { group, points, trigger: context.trigger || 'interval', event: context.event, partial: context.partial, now }, { dryRun: true });
      result = { route: routeName, messages: msgs.map((m) => ({ topic: m.topic, payload: m.payload, qos: m.qos, retain: m.retain, bytes: m.bytes, valid: m.valid, issues: m.issues })) };
    }
    out.log(JSON.stringify(result, null, 2) + '\n');
    const bad = (result.messages || []).some((m) => !m.valid) || (result.errors || []).length > 0;
    return bad ? 1 : 0;
  } finally {
    await integ.stop().catch(() => {});
  }
}

/**
 * @param {string[]} argv @param {{log: Function, err: Function}} [out] @param {{deps?: any, registry?: any}} [opts]
 * @returns {Promise<number>}
 */
async function fixtures(argv, out = DEFAULT_OUT, opts = {}) {
  // If the run never finishes (a promise nothing will resolve), Node exits when the loop is
  // empty: make that a failure with a message instead of a silent exit 0.
  let finished = false;
  const prevExit = process.exitCode;
  const onBeforeExit = () => {
    if (finished) return;
    out.err('fixtures: run did not finish (unresolved wait); results incomplete\n');
    process.exitCode = 3;
  };
  process.on('beforeExit', onBeforeExit);
  try {
    const code = await runFixturesCli(argv, out, opts);
    finished = true;
    return code;
  } finally {
    finished = true;
    process.removeListener('beforeExit', onBeforeExit);
    if (process.exitCode === 3 && prevExit !== 3) process.exitCode = prevExit;
  }
}

/** @param {string[]} argv @param {any} out @param {any} opts */
async function runFixturesCli(argv, out, opts) {
  const { flags, pos } = parseArgs(argv, ['only']);
  const deps = resolveDeps(opts.deps || {});
  const reg = opts.registry || makeRegistry(deps);
  // Files and directories are all added to ONE registry first, so `extends` between them resolves;
  // anything else is a protocol id.
  const files = [];
  const ids = [];
  for (const p of pos.length ? pos : ['protocols']) {
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) files.push(...walk(p));
    else if (fs.existsSync(p)) files.push(p);
    else ids.push(p);
  }
  const added = [];
  for (const f of files) {
    const e = reg.addFile(path.resolve(f));
    if (e) added.push(path.resolve(f));
  }
  /** @type {{label: string, compiled?: any, error?: string}[]} */
  const targets = [];
  for (const f of added) {
    const e = (reg.entries || []).find((x) => x.path === f);
    if (!e) continue;
    const label = path.relative(process.cwd(), f) || f;
    if (!e.valid) {
      const first = e.errors && e.errors[0];
      targets.push({ label, error: `definition invalid${first ? ` (${first.path || '<root>'}: ${first.message})` : ''}` });
    } else targets.push({ label, compiled: e.compiled });
  }
  for (const id of ids) {
    try {
      targets.push({ label: id, compiled: reg.get(id) });
    } catch (e) {
      targets.push({ label: id, error: /** @type {Error} */ (e).message });
    }
  }
  if (!targets.length) {
    out.err('fixtures: no protocol definitions found\n');
    return 1;
  }
  let failed = 0;
  let total = 0;
  let passed = 0;
  const report = [];
  for (const t of targets) {
    if (t.error) {
      failed++;
      report.push({ path: t.label, error: t.error });
      if (!flags.json) out.log(`FAIL  ${t.label}: ${t.error}\n`);
      continue;
    }
    const results = await runFixtures(t.compiled, { deps: opts.deps, only: typeof flags.only === 'string' ? flags.only.split(',') : undefined });
    const id = t.compiled.id || (t.compiled.definition && t.compiled.definition.metadata.id);
    report.push({ id, path: t.label, results });
    for (const r of results) {
      total++;
      if (!r.ok) failed++;
      else passed++;
      if (flags.json) continue;
      out.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${id} / ${r.name}\n`);
      if (!r.ok) {
        for (const e of r.errors) out.log(`      ${e}\n`);
        for (const d of r.diff) out.log(`      ${d}\n`);
      }
    }
  }
  if (flags.json) out.log(JSON.stringify(report, null, 2) + '\n');
  else out.log(`${passed}/${total} fixtures passed${targets.some((t) => t.error) ? `; ${targets.filter((t) => t.error).length} definition(s) invalid` : ''}\n`);
  return failed ? 1 : 0;
}

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith('.') || name === 'schema' || name === 'node_modules') continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ya?ml|json)$/i.test(name)) out.push(p);
  }
  return out;
}

/**
 * Convenience entry: main(['render', ...]) / main(['fixtures', ...]).
 * @param {string[]} argv @param {any} [out]
 */
async function main(argv, out = DEFAULT_OUT) {
  const [cmd, ...rest] = argv;
  if (cmd === 'render') return render(rest, out);
  if (cmd === 'fixtures') return fixtures(rest, out);
  out.err('usage: render|fixtures ...\n');
  return 2;
}

module.exports = { render, fixtures, main, parseArgs };
