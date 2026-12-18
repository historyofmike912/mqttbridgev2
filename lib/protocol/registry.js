'use strict';

/**
 * ProtocolRegistry (docs/internals.md §4): load definitions from directories,
 * resolve `extends`, schema-validate and compile them.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const YAML = require('yaml');
const { mergeDefinition, clean, isPlainObject } = require('./merge');
const { schemaErrors } = require('./schema');
const { compileDefinition } = require('./compile');
const { codedError } = require('./paths');
const semver = require('./semver');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_DIRS = [
  { dir: path.join(ROOT, 'protocols'), source: 'bundled' },
  { dir: path.join(ROOT, 'local', 'protocols'), source: 'local' },
];
const SKIP_SUBDIRS = new Set(['schema', 'examples', 'node_modules']);
const EXT_RE = /\.(ya?ml|json)$/i;

const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Parse YAML or JSON text.
 * @param {string} text
 * @param {string} [file]
 * @returns {{value: any, doc: any, lineCounter: any}}
 */
function parseText(text, file = '') {
  if (/\.json$/i.test(file)) {
    try {
      return { value: JSON.parse(text), doc: null, lineCounter: null };
    } catch (e) {
      throw codedError('E_PARSE', `invalid JSON: ${e.message}`);
    }
  }
  const lineCounter = new YAML.LineCounter();
  const doc = YAML.parseDocument(text, { lineCounter, prettyErrors: true, uniqueKeys: true });
  if (doc.errors && doc.errors.length) {
    const e = doc.errors[0];
    throw codedError('E_PARSE', `invalid YAML: ${e.message.split('\n')[0]}`, { line: e.linePos && e.linePos[0] && e.linePos[0].line });
  }
  return { value: doc.toJS({ maxAliasCount: 1000 }), doc, lineCounter };
}

/** Split a dotted path `roles.edge.outbound[0]["a b"]` into segments. */
function splitPath(p) {
  const out = [];
  const re = /([^.[\]]+)|\[(\d+)\]|\["((?:[^"\\]|\\.)*)"\]/g;
  let m;
  while ((m = re.exec(p))) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(Number(m[2]));
    else out.push(JSON.parse(`"${m[3]}"`));
  }
  return out;
}

function parseExtends(ext) {
  const s = String(ext);
  const at = s.indexOf('@');
  return at < 0 ? { id: s, range: undefined } : { id: s.slice(0, at), range: s.slice(at + 1) };
}

/**
 * @typedef {object} RegistryEntry
 * @property {string} id
 * @property {string} name
 * @property {string} version
 * @property {'bundled'|'local'|string} source
 * @property {string} path
 * @property {any} raw          the definition as written
 * @property {any} resolved     extends applied (null if resolution failed)
 * @property {import('./compile').CompiledProtocol|null} compiled
 * @property {boolean} valid
 * @property {Array<{path: string, message: string, code?: string, line?: number}>} errors
 */

class ProtocolRegistry {
  /**
   * @param {object} [opts]
   * @param {Array<string|{dir: string, source?: string}>} [opts.dirs]  default: protocols, local/protocols
   * @param {object} [opts.log]
   * @param {any} [opts.behaviors]  behavior registry ({name: module} | Map | {get}) for options validation
   * @param {string} [opts.schemaDir]  base for json_schema rule paths (default protocols/schema)
   * @param {boolean} [opts.recursive]  also scan subdirectories (except schema/, examples/); default true
   */
  constructor(opts = {}) {
    this.log = opts.log || noopLog;
    this.behaviors = opts.behaviors;
    this.schemaDir = opts.schemaDir;
    this.recursive = opts.recursive !== false;
    this.dirs = (opts.dirs || DEFAULT_DIRS).map((d, i) => {
      if (typeof d !== 'string') return { dir: path.resolve(d.dir), source: d.source || (i === 0 ? 'bundled' : 'local') };
      const abs = path.resolve(d);
      const source = abs.split(path.sep).includes('local') ? 'local' : i === 0 ? 'bundled' : 'local';
      return { dir: abs, source };
    });
    // Example protocols are part of the library: <bundled>/examples loads with source 'example'
    // (the bundled walk itself skips examples/ and schema/).
    if (opts.examples !== false) {
      for (const d of this.dirs.slice()) {
        if (d.source !== 'bundled') continue;
        const ex = path.join(d.dir, 'examples');
        if (!this.dirs.some((x) => x.dir === ex)) this.dirs.push({ dir: ex, source: 'example' });
      }
    }
    /** @type {RegistryEntry[]} */
    this.entries = [];
  }

  // ---------------------------------------------------------------- loading

  /** Load (or reload) every definition. */
  async load() {
    const files = [];
    for (const d of this.dirs) {
      for (const f of await listFiles(d.dir, this.recursive)) files.push({ file: f, source: d.source });
    }
    const texts = await Promise.all(files.map((f) => fsp.readFile(f.file, 'utf8').catch((e) => ({ error: e }))));
    this._build(files.map((f, i) => ({ ...f, text: texts[i] })));
    return this;
  }

  /** Synchronous load(), for CLI and stateless callers. */
  loadSync() {
    const files = [];
    for (const d of this.dirs) {
      for (const f of listFilesSync(d.dir, this.recursive)) files.push({ file: f, source: d.source });
    }
    this._build(
      files.map((f) => {
        let text;
        try {
          text = fs.readFileSync(f.file, 'utf8');
        } catch (e) {
          text = { error: e };
        }
        return { ...f, text };
      }),
    );
    return this;
  }

  _build(files) {
    this.entries = [];
    for (const f of files) {
      const e = this._parseEntry(f.text, f.file, f.source);
      if (e) this.entries.push(e);
    }
    this._processAll();
  }

  _parseEntry(text, file, source) {
    const base = path.basename(file).replace(EXT_RE, '');
    const entry = {
      id: base,
      name: base,
      version: '0.0.0',
      source,
      path: file,
      raw: null,
      resolved: null,
      compiled: null,
      valid: false,
      errors: [],
      _doc: null,
      _lines: null,
    };
    if (text && typeof text === 'object' && text.error) {
      entry.errors.push({ path: '', message: `cannot read file: ${text.error.message}`, code: 'E_IO' });
      return entry;
    }
    let parsed;
    try {
      parsed = parseText(text, file);
    } catch (e) {
      entry.errors.push({ path: '', message: e.message, code: e.code || 'E_PARSE', line: e.line });
      return entry;
    }
    const v = parsed.value;
    if (!isPlainObject(v) || !('apiVersion' in v || 'kind' in v || 'metadata' in v)) {
      // not a protocol definition (e.g. a sample payload); ignore
      this.log.debug('protocol registry: skipping non-definition file', { file });
      return null;
    }
    entry.raw = v;
    entry._doc = parsed.doc;
    entry._lines = parsed.lineCounter;
    const md = isPlainObject(v.metadata) ? v.metadata : {};
    if (typeof md.id === 'string') entry.id = md.id;
    if (typeof md.name === 'string') entry.name = md.name;
    if (typeof md.version === 'string') entry.version = md.version;
    return entry;
  }

  /**
   * Add an in-memory definition (tests, imports, CLI). Re-processes the registry.
   * @param {object} def
   * @param {{path?: string, source?: string}} [opts]
   * @returns {RegistryEntry}
   */
  add(def, opts = {}) {
    const md = (def && def.metadata) || {};
    const entry = {
      id: md.id || 'unnamed',
      name: md.name || md.id || 'unnamed',
      version: md.version || '0.0.0',
      source: opts.source || 'local',
      path: opts.path || '<memory>',
      raw: def,
      resolved: null,
      compiled: null,
      valid: false,
      errors: [],
      _doc: null,
      _lines: null,
    };
    this.entries.push(entry);
    this._processAll();
    return entry;
  }

  /**
   * Add a file (YAML/JSON) outside the registry dirs. Re-processes the registry.
   * @param {string} file
   * @param {string} [source]
   * @returns {RegistryEntry|null} null when the file is not a definition
   */
  addFile(file, source = 'local') {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      text = { error: e };
    }
    const abs = path.resolve(file);
    const existing = this.entries.findIndex((e) => e.path === abs);
    // re-adding a file that a directory load already found keeps its source (bundled/example)
    if (existing >= 0) source = this.entries[existing].source;
    if (existing >= 0) this.entries.splice(existing, 1);
    const entry = this._parseEntry(text, abs, source);
    if (!entry) return null;
    this.entries.push(entry);
    this._processAll();
    return entry;
  }

  _processAll() {
    // duplicate id@version within the same source
    const seen = new Map();
    for (const e of this.entries) {
      e.resolved = null;
      e.compiled = null;
      e.valid = false;
      e.errors = e.errors.filter((x) => x.code === 'E_PARSE' || x.code === 'E_IO');
      if (!e.raw) continue;
      const key = `${e.source}\u0000${e.id}@${e.version}`;
      if (seen.has(key)) {
        e.errors.push({ path: 'metadata.id', message: `duplicate definition ${e.id}@${e.version} (also in ${seen.get(key)})`, code: 'E_DUPLICATE' });
      } else seen.set(key, e.path);
    }
    for (const e of this.entries) {
      if (!e.raw || e.errors.length) continue;
      const r = this._validateEntry(e);
      e.resolved = r.resolved;
      e.compiled = r.compiled;
      e.errors.push(...r.errors);
      e.valid = !!r.compiled && e.errors.length === 0;
      for (const err of e.errors) {
        const line = this._locate(e, err.path);
        if (line) err.line = line;
      }
      if (!e.valid) this.log.warn('protocol definition invalid', { id: e.id, path: e.path, errors: e.errors.length });
    }
  }

  _validateEntry(e) {
    let resolved;
    try {
      resolved = this.resolve(e.raw);
    } catch (err) {
      return { resolved: null, compiled: null, errors: [{ path: err.path || 'extends', message: err.message, code: err.code || 'E_EXTENDS' }] };
    }
    const errors = schemaErrors(resolved);
    if (errors.length) return { resolved, compiled: null, errors };
    const c = compileDefinition(resolved, { behaviors: this.behaviors, schemaDir: this.schemaDir, source: e.source, path: e.path });
    return { resolved, compiled: c.compiled, errors: c.errors };
  }

  /** Line number (1-based) of a definition path in the entry's YAML source. */
  _locate(e, p) {
    if (!e._doc || !e._lines || typeof p !== 'string') return undefined;
    let segs = splitPath(p);
    while (segs.length) {
      try {
        const node = e._doc.getIn(segs, true);
        if (node && node.range) return e._lines.linePos(node.range[0]).line;
      } catch {
        /* path not in source */
      }
      segs = segs.slice(0, -1);
    }
    return undefined;
  }

  // ---------------------------------------------------------------- queries

  /** @returns {Array<{id, name, version, source, path, valid, errors, extends}>} */
  list() {
    return this.entries.map((e) => ({
      id: e.id,
      name: e.name,
      version: e.version,
      source: e.source,
      path: e.path,
      valid: e.valid,
      errors: e.errors.map((x) => ({ ...x })),
      extends: e.resolved && e.resolved.metadata ? e.resolved.metadata.extends || [] : [],
    }));
  }

  /**
   * Pick an entry by id and optional semver range: highest matching version,
   * local before bundled on a tie.
   * @param {string} id
   * @param {string} [range]
   * @param {{validOnly?: boolean, rawOnly?: boolean}} [o]
   */
  find(id, range, o = {}) {
    const cands = this.entries.filter((e) => e.id === id && (!o.rawOnly || e.raw) && (!o.validOnly || e.valid) && semver.satisfies(e.version, range));
    cands.sort((a, b) => semver.compare(b.version, a.version) || (a.source === 'local' ? -1 : b.source === 'local' ? 1 : 0));
    return cands[0] || null;
  }

  /**
   * @param {string} id
   * @param {string} [version]  exact version or semver range
   * @returns {import('./compile').CompiledProtocol}
   */
  get(id, version) {
    // the highest VALID matching version; an invalid newer file must not shadow a good one
    const e = this.find(id, version, { validOnly: true }) || this.find(id, version);
    if (!e) throw codedError('E_NOT_FOUND', `protocol '${id}'${version ? `@${version}` : ''} not found`, { id, version });
    if (!e.valid) {
      const first = e.errors[0];
      throw codedError('E_INVALID', `protocol '${id}@${e.version}' is invalid: ${first ? `${first.path || '<root>'}: ${first.message}` : 'unknown error'}`, {
        id,
        version: e.version,
        errors: e.errors,
      });
    }
    return e.compiled;
  }

  /** @returns {RegistryEntry|null} */
  entry(id, version) {
    return this.find(id, version);
  }

  /**
   * Apply `extends` (§9) using the definitions in this registry.
   * @param {object} def
   * @param {string[]} [stack]  ids being resolved (cycle detection)
   * @returns {object} resolved definition (`extends` removed, `metadata.extends` = chain)
   */
  resolve(def, stack) {
    if (!isPlainObject(def)) throw codedError('E_SCHEMA', 'definition must be an object', { path: '' });
    const myId = def.metadata && def.metadata.id;
    const chain = stack || (myId ? [myId] : []);
    if (def.extends === undefined || def.extends === null || def.extends === '') {
      const out = clean(def);
      delete out.extends;
      return out;
    }
    const { id, range } = parseExtends(def.extends);
    if (chain.includes(id)) {
      throw codedError('E_EXTENDS_CYCLE', `extends cycle: ${[...chain, id].join(' -> ')}`, { path: 'extends' });
    }
    const base = this.find(id, range, { rawOnly: true });
    if (!base) throw codedError('E_EXTENDS_MISSING', `extends: base protocol '${def.extends}' not found`, { path: 'extends' });
    let baseResolved;
    try {
      baseResolved = this.resolve(base.raw, [...chain, id]);
    } catch (e) {
      if (e.code === 'E_EXTENDS_CYCLE') throw e;
      throw codedError(e.code || 'E_EXTENDS', `extends: base '${id}' cannot be resolved: ${e.message}`, { path: 'extends' });
    }
    return mergeDefinition(baseResolved, def);
  }

  /**
   * Resolve, schema-validate and compile an arbitrary definition (e.g. a
   * protocol with integration `overrides` merged in) without adding it.
   * @param {object} def
   * @returns {{valid: boolean, errors: Array<{path, message, code}>, resolved: any, compiled: any}}
   */
  check(def) {
    const r = this._validateEntry({ raw: def, source: 'memory', path: '<memory>' });
    return { valid: !!r.compiled && r.errors.length === 0, errors: r.errors, resolved: r.resolved, compiled: r.compiled };
  }

  /**
   * @param {string} id
   * @param {{flatten?: boolean, version?: string}} [opts]
   * @returns {string} YAML
   */
  exportDefinition(id, opts = {}) {
    const e = this.find(id, opts.version, { rawOnly: true });
    if (!e) throw codedError('E_NOT_FOUND', `protocol '${id}' not found`, { id });
    let obj;
    if (opts.flatten) {
      obj = e.resolved || this.resolve(e.raw);
    } else {
      obj = e.raw;
    }
    return YAML.stringify(obj, { lineWidth: 0, aliasDuplicateObjects: false });
  }
}

async function listFiles(dir, recursive, depth = 0) {
  let ents;
  try {
    ents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const d of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    if (d.name.startsWith('.')) continue;
    const p = path.join(dir, d.name);
    if (d.isFile() && EXT_RE.test(d.name)) out.push(p);
    else if (d.isDirectory() && recursive && depth === 0 && !SKIP_SUBDIRS.has(d.name)) out.push(...(await listFiles(p, recursive, depth + 1)));
  }
  return out;
}

function listFilesSync(dir, recursive, depth = 0) {
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const d of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    if (d.name.startsWith('.')) continue;
    const p = path.join(dir, d.name);
    if (d.isFile() && EXT_RE.test(d.name)) out.push(p);
    else if (d.isDirectory() && recursive && depth === 0 && !SKIP_SUBDIRS.has(d.name)) out.push(...listFilesSync(p, recursive, depth + 1));
  }
  return out;
}

module.exports = { ProtocolRegistry, parseText, splitPath, DEFAULT_DIRS, ROOT };
