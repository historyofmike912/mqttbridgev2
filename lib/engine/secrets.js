'use strict';
/**
 * File-backed secret store over local/secrets/<path> (one file per secret), referenced from
 * connection profiles as {"secretRef": "<path>"}. Paths are relative, '/'-separated, and may not
 * escape the secrets directory.
 *
 * NF has no vault: anyone with automation read scope can read app files.
 */
const fs = require('fs');
const path = require('path');
const { codedError } = require('./util');

class FileSecrets {
  /** @param {{dir: string}} opts */
  constructor(opts) {
    this.dir = path.resolve(opts.dir);
  }

  /**
   * Resolve a secret path safely.
   * @param {string} ref
   * @returns {string} absolute file path
   */
  resolvePath(ref) {
    if (typeof ref !== 'string' || !ref.trim()) throw codedError('E_SECRET', 'secret path is empty');
    if (ref.includes('\0')) throw codedError('E_SECRET', 'secret path contains NUL');
    if (path.isAbsolute(ref) || /^[A-Za-z]:/.test(ref) || ref.startsWith('\\')) throw codedError('E_SECRET', `secret path must be relative: ${ref}`);
    const parts = ref.split(/[\\/]+/);
    if (parts.some((p) => p === '..' || p === '.')) throw codedError('E_SECRET', `secret path may not contain . or .. segments: ${ref}`);
    const abs = path.resolve(this.dir, ...parts.filter(Boolean));
    if (abs !== this.dir && !abs.startsWith(this.dir + path.sep)) throw codedError('E_SECRET', `secret path escapes the secrets directory: ${ref}`);
    if (abs === this.dir) throw codedError('E_SECRET', 'secret path names the directory');
    // Refuse symlinks that point outside the directory. A path that does not exist yet (a new
    // secret) is checked through its nearest existing parent, so a linked folder cannot redirect it.
    try {
      const realDir = fs.realpathSync(this.dir);
      let probe = abs;
      while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
      const real = fs.realpathSync(probe);
      if (real !== realDir && !real.startsWith(realDir + path.sep)) throw codedError('E_SECRET', `secret path escapes the secrets directory: ${ref}`);
    } catch (e) {
      if (/** @type {any} */ (e).code === 'E_SECRET') throw e;
    }
    return abs;
  }

  /** @param {string|{secretRef: string}} ref */
  _ref(ref) {
    return typeof ref === 'object' && ref ? ref.secretRef : ref;
  }

  /**
   * @param {string|{secretRef: string}} ref
   * @returns {Promise<Buffer>}
   */
  async getBuffer(ref) {
    const file = this.resolvePath(this._ref(ref));
    try {
      return await fs.promises.readFile(file);
    } catch (e) {
      if (/** @type {any} */ (e).code === 'ENOENT') throw codedError('E_SECRET_MISSING', `secret not found: ${this._ref(ref)}`);
      throw e;
    }
  }

  /** @param {string|{secretRef: string}} ref @returns {Promise<string>} */
  async get(ref) {
    return (await this.getBuffer(ref)).toString('utf8');
  }

  /** Alias of get(). @param {string|{secretRef: string}} ref */
  read(ref) {
    return this.get(ref);
  }

  /** @param {string|{secretRef: string}} ref */
  async has(ref) {
    try {
      await fs.promises.access(this.resolvePath(this._ref(ref)));
      return true;
    } catch {
      return false;
    }
  }

  /** @param {string} ref @param {string|Buffer} value */
  async set(ref, value) {
    const file = this.resolvePath(ref);
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, value, { mode: 0o600 });
    await fs.promises.rename(tmp, file);
  }

  /** @param {string} ref */
  async delete(ref) {
    try {
      await fs.promises.unlink(this.resolvePath(ref));
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'ENOENT') throw e;
    }
  }

  /** @param {string} [prefix] @returns {Promise<string[]>} relative paths */
  async list(prefix) {
    const out = [];
    const walk = async (dir, rel) => {
      let ents = [];
      try {
        ents = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), r);
        else if (e.isFile() && !e.name.endsWith('.tmp')) out.push(r);
      }
    };
    await walk(this.dir, '');
    return prefix ? out.filter((p) => p.startsWith(prefix)) : out;
  }
}

module.exports = { FileSecrets };
