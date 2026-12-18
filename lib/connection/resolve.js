'use strict';
/**
 * resolveConnection(profile, {secrets, log}) -> ResolvedConnection
 *
 * @typedef {object} Lock
 * @property {string} field   profile path, e.g. 'publish.qos'
 * @property {any} value      forced value, or {max}|{min}|{enum} for range locks, or null (field removed)
 * @property {string} reason
 * @property {boolean} [derived]  informational: the preset computes this field
 *
 * @typedef {object} Constraints
 * @property {number} maxQos
 * @property {'allowed'|'forbidden'} retain
 * @property {string[]} protocolVersions
 * @property {number|null} maxPayloadBytes
 * @property {number|null} maxSubscriptions
 * @property {'free'|'validated'|'fixed'|'templated'} topicPolicy
 *
 * @typedef {object} ResolvedConnection
 * @property {string} id
 * @property {string} provider
 * @property {string} url
 * @property {object} mqttOptions        options for mqtt.connect (reconnectPeriod 0, manualConnect)
 * @property {import('./credential-source').CredentialSource} credentialSource
 * @property {import('./topic-policy').TopicMapper} topicMapper
 * @property {Lock[]} locks
 * @property {Constraints} constraints
 * @property {{initialDelayMs: number, maxDelayMs: number, multiplier: number, jitter: number, authFailureDelayMs: number, refreshRatio: number}} reconnect
 * @property {{qos: number, retain: boolean, maxInflight: number, maxPayloadBytes: number|null, messageExpiryIntervalSec?: number}} publish
 * @property {{topic: string, payload: Buffer, qos: number, retain: boolean, properties?: object}|null} will
 * @property {{transport: string, host: string, port: number, path?: string, clientId: string, protocolVersion: string}} endpoint
 * @property {string[]} warnings
 * @property {object} [identity]   provider identity details (e.g. IoT Hub device/module)
 */
const Ajv2020 = require('ajv/dist/2020').default;
const addFormats = require('ajv-formats').default || require('ajv-formats');
const schema = require('./profile.schema.json');
const { getPreset } = require('./presets');
const { mkErr, getSecret, getSecretString, interpolate, deepMerge, getPath, getDefaultClock, nullLog } = require('./util');

const DEFAULT_PORTS = { tcp: 1883, tls: 8883, ws: 80, wss: 443 };
const PROTO = { tcp: 'mqtt', tls: 'mqtts', ws: 'ws', wss: 'wss' };

let validator = null;
function getValidator() {
  if (!validator) {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    validator = ajv.compile(schema);
  }
  return validator;
}

/**
 * Validate a profile against profile.schema.json.
 * @param {any} profile
 * @returns {{valid: boolean, errors: {path: string, message: string}[]}}
 */
function validateProfile(profile) {
  const v = getValidator();
  const valid = v(profile);
  const errors = valid ? [] : (v.errors || []).map((e) => ({ path: e.instancePath.replace(/^\//, '').replace(/\//g, '.') || '(root)', message: e.message + (e.params && e.params.additionalProperty ? `: ${e.params.additionalProperty}` : '') }));
  return { valid, errors: dedupe(errors) };
}

function dedupe(errs) {
  const seen = new Set();
  return errs.filter((e) => {
    const k = e.path + e.message;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function setPath(obj, p, value) {
  const keys = p.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  if (value === undefined || value === null) delete cur[keys[keys.length - 1]];
  else cur[keys[keys.length - 1]] = value;
}

/**
 * Apply preset locks to the (defaulted) profile. Returns warnings for values
 * the user set that a lock overrode.
 * @param {any} p
 * @param {import('./resolve').Lock[]} locks
 */
function applyLocks(p, locks) {
  const warnings = [];
  for (const l of locks) {
    if (l.derived) continue;
    const cur = getPath(p, l.field);
    const v = l.value;
    if (v === null) {
      if (cur !== undefined) {
        warnings.push(`${l.field} removed: ${l.reason}`);
        setPath(p, l.field, undefined);
      }
    } else if (typeof v === 'object' && !Array.isArray(v)) {
      if (cur === undefined) continue;
      if (v.max != null && cur > v.max) {
        warnings.push(`${l.field} lowered from ${cur} to ${v.max}: ${l.reason}`);
        setPath(p, l.field, v.max);
      } else if (v.min != null && cur < v.min) {
        warnings.push(`${l.field} raised from ${cur} to ${v.min}: ${l.reason}`);
        setPath(p, l.field, v.min);
      } else if (v.enum && !v.enum.includes(cur)) {
        throw mkErr('E_LOCKED', `${l.field} must be one of ${v.enum.join(', ')}: ${l.reason}`, { field: l.field });
      }
    } else {
      if (cur !== undefined && JSON.stringify(cur) !== JSON.stringify(v)) warnings.push(`${l.field} set to ${JSON.stringify(v)} (was ${JSON.stringify(cur)}): ${l.reason}`);
      setPath(p, l.field, Array.isArray(v) ? [...v] : v);
    }
  }
  return warnings;
}

/**
 * @param {any} profile
 * @param {object} [opts]
 * @param {{get(ref: string): Promise<string|Buffer>}} [opts.secrets]
 * @param {any} [opts.log]
 * @param {any} [opts.clock]
 * @param {object} [opts.vars]   values for {{ … }} placeholders in clientId (e.g. {site: {id}})
 * @param {Function} [opts.fetch] injected fetch (Entra token requests)
 * @param {object} [opts.env]    environment (AWS_* fallbacks); default process.env
 * @param {boolean} [opts.skipValidation]
 * @returns {Promise<ResolvedConnection>}
 */
async function resolveConnection(profile, opts = {}) {
  const log = opts.log || nullLog;
  const clock = opts.clock || getDefaultClock();
  if (!opts.skipValidation) {
    const { valid, errors } = validateProfile(profile);
    if (!valid) throw mkErr('E_SCHEMA', `invalid connection profile: ${errors.map((e) => `${e.path} ${e.message}`).join('; ')}`, { errors });
  }
  const provider = profile.provider || 'generic';
  const preset = getPreset(provider);
  if (!preset) throw mkErr('E_CONFIG', `unknown provider '${provider}'`, { field: 'provider' });

  /** @type {any} */
  const p = deepMerge(preset.defaults || {}, profile);
  const locks = (preset.locks ? preset.locks(p) : []).map((l) => ({ ...l }));
  const warnings = applyLocks(p, locks);
  for (const w of warnings) log.warn(`connection ${profile.id}: ${w}`);

  const rc = {
    initialDelayMs: 1000, maxDelayMs: 120000, multiplier: 2, jitter: 0.2, authFailureDelayMs: 60000, refreshRatio: 0.8,
    ...(p.reconnect || {}),
  };

  const vars = { conn: { id: profile.id, provider }, ...(opts.vars || {}) };
  const clientIdTemplate = p.clientId || `nf-bridge-${profile.id}`;
  const ctx = {
    secrets: opts.secrets,
    log,
    clock,
    vars,
    env: opts.env,
    fetch: opts.fetch,
    refreshRatio: rc.refreshRatio,
    clientId: interpolate(clientIdTemplate, vars),
    get: (value, field) => getSecret(value, opts.secrets, field),
    getString: (value, field) => getSecretString(value, opts.secrets, field),
  };

  const partial = await preset.resolve(p, ctx);

  const transport = partial.transport || p.transport || 'tls';
  const host = partial.host || p.host;
  const port = partial.port || p.port || DEFAULT_PORTS[transport];
  const wsPath = partial.path || p.path || '/mqtt';
  const clientId = partial.clientId || ctx.clientId;
  if (/\{\{/.test(clientId)) throw mkErr('E_CONFIG', `clientId '${clientId}' has unresolved placeholders`, { field: 'clientId' });
  const protocolVersion = p.protocolVersion || '3.1.1';
  const isWs = transport === 'ws' || transport === 'wss';
  const isTls = transport === 'tls' || transport === 'wss';
  const url = `${PROTO[transport]}://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}${isWs ? wsPath : ''}`;

  /** @type {any} */
  const mqttOptions = {
    protocolVersion: protocolVersion === '5' ? 5 : 4,
    clientId,
    keepalive: p.keepalive ?? 60,
    clean: p.clean !== false,
    connectTimeout: p.connectTimeoutMs ?? 30000,
    reconnectPeriod: 0,
    manualConnect: true,
    resubscribe: false, // MqttConnection tracks and restores subscriptions itself
    queueQoSZero: true,
  };
  if (protocolVersion === '5') {
    const props = { ...(p.properties || {}) };
    if (p.sessionExpirySec != null) props.sessionExpiryInterval = p.sessionExpirySec;
    mqttOptions.properties = props;
  }
  if (isTls) {
    const tls = p.tls || {};
    const ca = await ctx.get(tls.ca, 'tls.ca');
    const cert = await ctx.get(tls.cert, 'tls.cert');
    const key = await ctx.get(tls.key, 'tls.key');
    const passphrase = await ctx.getString(tls.passphrase, 'tls.passphrase');
    const pfx = await ctx.get(tls.pfx, 'tls.pfx');
    if (ca) mqttOptions.ca = ca;
    if (cert) mqttOptions.cert = cert;
    if (key) mqttOptions.key = key;
    if (passphrase) mqttOptions.passphrase = passphrase;
    if (pfx) mqttOptions.pfx = Buffer.isBuffer(pfx) && !looksBase64(pfx) ? pfx : Buffer.from(String(pfx).trim(), 'base64');
    if (tls.servername) mqttOptions.servername = tls.servername;
    if (tls.alpn && tls.alpn.length) mqttOptions.ALPNProtocols = [...tls.alpn];
    mqttOptions.minVersion = tls.minVersion || 'TLSv1.2';
    mqttOptions.rejectUnauthorized = tls.insecureSkipVerify !== true;
    if (tls.insecureSkipVerify === true) {
      warnings.push('tls.insecureSkipVerify is on: the broker certificate is not verified');
      log.warn(`connection ${profile.id}: TLS certificate verification is disabled`);
    }
  }
  if (p.proxy && p.proxy.socks) mqttOptions.socksProxy = p.proxy.socks;
  if (Array.isArray(p.servers) && p.servers.length) {
    mqttOptions.servers = [{ host, port }, ...p.servers.map((s) => ({ host: s.host, port: s.port || port }))];
  }
  // Preset overrides (ALPN, auth method properties, transformWsUrl…)
  if (partial.mqttOptions) {
    for (const [k, v] of Object.entries(partial.mqttOptions)) {
      if (k === 'properties') mqttOptions.properties = { ...(mqttOptions.properties || {}), ...v };
      else mqttOptions[k] = v;
    }
  }
  if (mqttOptions.properties && protocolVersion !== '5') delete mqttOptions.properties;

  // Constraints
  const pc = preset.constraints ? preset.constraints(p) : {};
  const constraints = {
    maxQos: 2,
    retain: 'allowed',
    protocolVersions: ['3.1.1', '5'],
    maxPayloadBytes: null,
    maxSubscriptions: null,
    topicPolicy: 'free',
    ...pc,
  };
  const pub = p.publish || {};
  if (pub.maxPayloadBytes) constraints.maxPayloadBytes = constraints.maxPayloadBytes ? Math.min(constraints.maxPayloadBytes, pub.maxPayloadBytes) : pub.maxPayloadBytes;
  if (!constraints.protocolVersions.includes(protocolVersion)) {
    throw mkErr('E_LOCKED', `${preset.label} does not support MQTT ${protocolVersion}`, { field: 'protocolVersion' });
  }

  let will = null;
  if (p.will && p.will.topic) {
    will = {
      topic: p.will.topic,
      payload: Buffer.from(p.will.payload || '', p.will.payloadEncoding === 'base64' ? 'base64' : 'utf8'),
      qos: Math.min(p.will.qos ?? 0, constraints.maxQos),
      retain: constraints.retain === 'forbidden' ? false : !!p.will.retain,
    };
    if (p.will.delayIntervalSec != null && protocolVersion === '5') will.properties = { willDelayInterval: p.will.delayIntervalSec };
  }

  return {
    id: profile.id,
    name: profile.name || profile.id,
    provider,
    url,
    mqttOptions,
    credentialSource: partial.credentialSource,
    topicMapper: partial.topicMapper,
    locks: [...locks, ...(partial.locks || [])],
    constraints,
    reconnect: rc,
    publish: {
      qos: Math.min(pub.qos ?? 1, constraints.maxQos),
      retain: constraints.retain === 'forbidden' ? false : !!pub.retain,
      maxInflight: pub.maxInflight || 100,
      maxPayloadBytes: constraints.maxPayloadBytes,
      messageExpiryIntervalSec: pub.messageExpiryIntervalSec,
    },
    will,
    endpoint: { transport, host, port, path: isWs ? wsPath : undefined, clientId, protocolVersion },
    identity: partial.identity,
    warnings,
  };
}

/**
 * Point a resolved connection at a different host/port (tunnels, gateways, tests),
 * keeping everything else (credentials, TLS servername, topic policy).
 * @param {ResolvedConnection} r
 * @param {{host?: string, port?: number}} o
 * @returns {ResolvedConnection}
 */
function withEndpoint(r, { host, port } = {}) {
  const e = { ...r.endpoint, host: host || r.endpoint.host, port: port || r.endpoint.port };
  const h = e.host.includes(':') && !e.host.startsWith('[') ? `[${e.host}]` : e.host;
  const out = { ...r, endpoint: e, url: `${PROTO[e.transport]}://${h}:${e.port}${e.path || ''}`, mqttOptions: { ...r.mqttOptions } };
  if (host && host !== r.endpoint.host && !out.mqttOptions.servername && (e.transport === 'tls' || e.transport === 'wss')) {
    // keep verifying the certificate against the original name
    out.mqttOptions.servername = r.endpoint.host;
  }
  return out;
}

function looksBase64(buf) {
  return /^[A-Za-z0-9+/=\s]+$/.test(buf.toString('latin1'));
}

module.exports = { resolveConnection, validateProfile, applyLocks, withEndpoint, schema };
