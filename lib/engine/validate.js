'use strict';
/**
 * Offline validation of an integration file (admin `validate {integration}`): the connection
 * exists, the protocol resolves and is valid, parameters pass, connection constraints hold, and
 * the role compiles with its behaviors. It starts a throwaway offline Integration over the NF
 * fake, so nothing touches NF or the broker.
 */
const fs = require('fs');
const path = require('path');
const { Integration } = require('./integration');
const { resolveDeps } = require('./deps');
const { errMessage } = require('./util');

/**
 * @param {{root: string, id?: string, config?: any, registry: any, deps?: any}} opts
 * @returns {Promise<{valid: boolean, errors: {path: string, message: string}[], warnings: string[]}>}
 */
async function validateIntegration(opts) {
  const errors = [];
  const warnings = [];
  const deps = resolveDeps(opts.deps || {});
  let config = opts.config;
  if (!config) {
    if (!opts.id || !/^[A-Za-z0-9._-]+$/.test(opts.id)) return { valid: false, errors: [{ path: '', message: 'invalid integration id' }], warnings };
    try {
      config = JSON.parse(fs.readFileSync(path.join(opts.root, 'local', 'integrations', `${opts.id}.json`), 'utf8'));
    } catch (e) {
      return { valid: false, errors: [{ path: '', message: `cannot read integration: ${errMessage(e)}` }], warnings };
    }
  }
  if (!config.id) config.id = opts.id;
  if (config.role !== 'host' && config.role !== 'edge') errors.push({ path: 'role', message: 'role must be host or edge' });
  let profile = null;
  if (!config.connection) errors.push({ path: 'connection', message: 'connection is required' });
  else if (!/^[A-Za-z0-9._-]+$/.test(String(config.connection))) errors.push({ path: 'connection', message: 'invalid connection id' });
  else {
    try {
      profile = JSON.parse(fs.readFileSync(path.join(opts.root, 'local', 'connections', `${config.connection}.json`), 'utf8'));
    } catch (e) {
      errors.push({ path: 'connection', message: `connection ${config.connection} not found or unreadable` });
    }
  }
  let protocol = null;
  const ref = config.protocol;
  const pid = typeof ref === 'string' ? ref : ref && ref.id;
  try {
    protocol = opts.registry.get(pid, typeof ref === 'object' && ref ? ref.version : undefined);
  } catch (e) {
    errors.push({ path: 'protocol', message: errMessage(e) });
  }
  warnings.push(...mappingWarnings(config.mapping));
  if (protocol && !errors.some((e) => e.path === 'role')) {
    const integ = new Integration({ config, protocol, profile, nf: deps.nfFake.create(), deps, offline: true, registry: opts.registry });
    try {
      await integ.start();
      for (const i of integ.issues) warnings.push(i.message);
      if (integ.exporter) for (const i of integ.exporter.issues) warnings.push(i.message);
    } catch (e) {
      const err = /** @type {any} */ (e);
      const errPath = err.code === 'E_PARAMS' ? 'params' : err.code === 'E_MAPPING' ? 'mapping.templates' : '';
      if (Array.isArray(err.errors) && err.errors.length) for (const x of err.errors) errors.push(typeof x === 'string' ? { path: errPath, message: x } : { path: x.path || '', message: x.message });
      else if (Array.isArray(err.violations)) for (const v of err.violations) errors.push({ path: 'connection', message: v });
      else errors.push({ path: err.path || '', message: errMessage(err) });
    } finally {
      await integ.stop().catch(() => {});
    }
  }
  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Mapping rows that load but will not work: asset values that cannot be an MQTT topic level
 * (`udmi-electracom` uses site, system, floor and device as levels, and refuses such a value when
 * it renders), point-template subtypes no asset has, and assets whose points get no template.
 * The same checks run on `mapping-import`; these catch a mapping written by hand.
 * @param {any} mapping
 * @returns {string[]}
 */
function mappingWarnings(mapping) {
  if (!mapping || typeof mapping !== 'object') return [];
  const { topicLevelProblem, crossCheck } = require('../mapping/csv');
  const out = [];
  (Array.isArray(mapping.assets) ? mapping.assets : []).forEach((a, i) => {
    if (!a || typeof a !== 'object') return;
    for (const col of ['device', 'site', 'system', 'floor']) {
      const why = topicLevelProblem(a[col]);
      if (why) out.push(`mapping.assets[${i}].${col} "${a[col]}" contains ${why}, so it cannot be one MQTT topic level`);
    }
  });
  const x = crossCheck({ assets: Array.isArray(mapping.assets) ? mapping.assets : [], pointTemplates: Array.isArray(mapping.pointTemplates) ? mapping.pointTemplates : [] });
  out.push(...x.assets, ...x.pointTemplates);
  return out;
}

module.exports = { validateIntegration, mappingWarnings };
