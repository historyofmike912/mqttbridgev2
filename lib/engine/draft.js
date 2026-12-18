'use strict';
/**
 * Check a protocol draft (YAML or JSON text) in one call, without saving anything: parse,
 * schema-validate and compile, run every fixture and report what each one produced, and list
 * routes that no fixture covers. Backs the admin `check-draft` action (the UI's Editor tab).
 *
 * Every error, warning and fixture carries a `line` in the draft when one can be found.
 */
const { parseProtocolText, lineOf } = require('../protocol/source');
const { runFixtures } = require('./fixtures');
const { routesOf, uncoveredRoutes } = require('./coverage');
const { errMessage } = require('./util');

const MAX_DRAFT_BYTES = 512 * 1024;

/**
 * @param {string} text the draft
 * @param {{registry: any, behaviors?: any, timeoutMs?: number}} opts
 *   `registry` resolves `extends` and tells whether the id/version is already taken.
 * @returns {Promise<{
 *   ok: boolean, valid: boolean, metadata?: any,
 *   errors: {path: string, message: string, line?: number}[],
 *   warnings: {path?: string, message: string, line?: number, code?: string}[],
 *   routes: string[],
 *   fixtures: {name: string, ok: boolean, role?: string, route?: string, diff: string[], errors: string[], actual?: any, line?: number, inherited?: boolean}[],
 * }>}
 *   `valid`: the definition parses, matches the schema and compiles. `ok`: valid and every
 *   fixture passes.
 */
async function checkDraft(text, opts) {
  const out = { ok: false, valid: false, metadata: undefined, errors: [], warnings: [], routes: [], fixtures: [] };
  const src = String(text ?? '');
  if (!src.trim()) {
    out.errors.push({ path: '', message: 'the draft is empty' });
    return out;
  }
  if (Buffer.byteLength(src) > MAX_DRAFT_BYTES) {
    out.errors.push({ path: '', message: `the draft is larger than ${MAX_DRAFT_BYTES / 1024} KiB` });
    return out;
  }
  const parsed = parseProtocolText(src);
  if (parsed.error) {
    out.errors.push(parsed.error);
    return out;
  }
  const def = parsed.obj;
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    out.errors.push({ path: '', message: 'a protocol definition is a mapping (apiVersion, kind, metadata, roles, …)', line: 1 });
    return out;
  }
  const doc = parsed.doc;
  const at = (p) => lineOf(doc, p);
  out.metadata = def.metadata && typeof def.metadata === 'object'
    ? { id: def.metadata.id, name: def.metadata.name, version: def.metadata.version, extends: def.extends || undefined }
    : undefined;

  const reg = opts.registry;
  const saved = reg.behaviors;
  if (opts.behaviors) reg.behaviors = opts.behaviors;
  let checked;
  try {
    checked = reg.check(def);
  } finally {
    reg.behaviors = saved;
  }
  out.errors = (checked.errors || []).map((e) => ({ path: e.path || '', message: e.message, line: at(e.path) }));
  out.valid = !!checked.valid;

  // Saving writes local/protocols/<id>-<version>.yaml, and a local definition wins over a
  // bundled or example one with the same id and version. Say so before anyone saves.
  const id = out.metadata && out.metadata.id;
  const version = out.metadata && out.metadata.version;
  if (id && version !== undefined) {
    const same = (typeof reg.list === 'function' ? reg.list() : []).filter((e) => e.id === id && String(e.version) === String(version));
    for (const e of same) {
      const local = e.source === 'local';
      out.warnings.push({
        path: 'metadata.version',
        code: local ? 'W_REPLACES_LOCAL' : 'W_SHADOWS_LIBRARY',
        message: local
          ? `${id} ${version} is already saved (${e.path || 'local'}); saving replaces it. Bump the version to keep the old one.`
          : `${id} ${version} is ${e.source === 'example' ? 'an example' : 'a bundled'} protocol; a saved copy with the same id and version would replace it for every integration that uses it. Change metadata.id first.`,
        line: at(local ? 'metadata.version' : 'metadata.id'),
      });
    }
  }
  if (!checked.compiled || !out.valid) return out;

  const compiled = checked.compiled;
  out.routes = routesOf(compiled);
  const defFixtures = Array.isArray(def.fixtures) ? def.fixtures : [];
  let results = [];
  try {
    results = await runFixtures(compiled, { behaviors: opts.behaviors, withActual: true, timeoutMs: opts.timeoutMs });
  } catch (e) {
    out.errors.push({ path: 'fixtures', message: `fixtures could not run: ${errMessage(e)}`, line: at('fixtures') });
  }
  // With `extends`, the base's fixtures are inherited (merged by name): they have no line here.
  out.fixtures = results.map((r) => {
    const i = defFixtures.findIndex((f) => f && f.name === r.name);
    return Object.assign({}, r, i >= 0 ? { line: at(`fixtures[${i}]`) } : { inherited: true });
  });

  if (!out.fixtures.length) {
    out.warnings.push({ path: 'fixtures', message: 'no fixtures: add one per route, copied from the spec\'s sample messages', line: at('fixtures') });
  } else {
    for (const r of await uncoveredRoutes(compiled)) {
      const [role, dir, name] = r.split(':');
      out.warnings.push({ path: `roles.${role}.${dir}`, message: dir === 'writes' ? `host writes have no fixture (driverWrites)` : `route ${name} (${role} ${dir}) has no fixture`, line: routeLine(def, doc, role, dir, name) });
    }
  }
  out.ok = out.valid && out.fixtures.every((f) => f.ok) && !out.errors.length;
  return out;
}

/** @param {any} def @param {any} doc @param {string} role @param {string} dir @param {string} name */
function routeLine(def, doc, role, dir, name) {
  const list = def.roles && def.roles[role] && def.roles[role][dir];
  if (Array.isArray(list)) {
    const i = list.findIndex((r) => r && r.name === name);
    if (i >= 0) return lineOf(doc, `roles.${role}.${dir}[${i}]`);
  }
  return lineOf(doc, `roles.${role}.${dir}`);
}

module.exports = { checkDraft, MAX_DRAFT_BYTES };
