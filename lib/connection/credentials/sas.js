'use strict';
/**
 * Azure Shared Access Signatures (IoT Hub device/module tokens).
 *
 * The output is byte-for-byte identical to NF's Go implementation
 * (gobac src/sparkplug/azure.go GenerateSharedAccessSignature): the string
 * to sign is `QueryEscape(sr) + "\n" + se`, and the token is
 * `"SharedAccessSignature " + url.Values{sr, sig, se[, skn]}.Encode()`, i.e.
 * keys sorted and every key/value escaped with Go's url.QueryEscape.
 */
const crypto = require('node:crypto');

/**
 * Go's url.QueryEscape: everything except [A-Za-z0-9-_.~] is %XX-escaped
 * (upper-case hex), and space becomes '+'.
 * @param {string} s
 * @returns {string}
 */
function goQueryEscape(s) {
  return encodeURIComponent(String(s))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}

/** Inverse of goQueryEscape. */
function goQueryUnescape(s) {
  return decodeURIComponent(String(s).replace(/\+/g, ' '));
}

/**
 * Go's url.Values.Encode(): keys sorted, `k=v` pairs joined by '&'.
 * @param {Record<string,string>} values
 */
function encodeValues(values) {
  return Object.keys(values)
    .sort()
    .map((k) => goQueryEscape(k) + '=' + goQueryEscape(values[k]))
    .join('&');
}

/**
 * Resource URI for a device or module identity: `{host}/devices/{id}[/modules/{m}]`.
 * @param {string} hostName
 * @param {string} deviceId
 * @param {string} [moduleId]
 */
function sasResourceUri(hostName, deviceId, moduleId) {
  return `${hostName}/devices/${deviceId}${moduleId ? `/modules/${moduleId}` : ''}`;
}

/**
 * Generate a SAS token.
 * @param {object} o
 * @param {string} o.resourceUri  e.g. `myhub.azure-devices.net/devices/dev1`
 * @param {string|Buffer} o.key  base64 string (as in connection strings) or raw key bytes
 * @param {number} o.expiry  absolute expiry, unix seconds
 * @param {string} [o.keyName]  SharedAccessKeyName (policy tokens only; adds `skn`)
 * @returns {string}
 */
function generateSas({ resourceUri, key, expiry, keyName }) {
  if (!resourceUri) throw Object.assign(new Error('SAS: resourceUri is required'), { code: 'E_CREDENTIALS' });
  if (!Number.isFinite(expiry)) throw Object.assign(new Error('SAS: expiry must be unix seconds'), { code: 'E_CREDENTIALS' });
  const keyBuf = Buffer.isBuffer(key) ? key : decodeKey(key);
  const se = String(Math.floor(expiry));
  const toSign = `${goQueryEscape(resourceUri)}\n${se}`;
  const sig = crypto.createHmac('sha256', keyBuf).update(toSign).digest('base64');
  const values = { sr: resourceUri, sig, se };
  if (keyName) values.skn = keyName;
  return 'SharedAccessSignature ' + encodeValues(values);
}

function decodeKey(key) {
  const s = String(key || '').trim();
  if (!s || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) {
    throw Object.assign(new Error('SAS: SharedAccessKey is not valid base64'), { code: 'E_CREDENTIALS' });
  }
  return Buffer.from(s, 'base64');
}

/**
 * Parse a SAS token back into its fields.
 * @param {string} token
 * @returns {{sr: string, sig: string, se: number, skn?: string}}
 */
function parseSas(token) {
  const s = String(token || '');
  const prefix = 'SharedAccessSignature ';
  if (!s.startsWith(prefix)) throw Object.assign(new Error('not a SharedAccessSignature'), { code: 'E_CREDENTIALS' });
  /** @type {any} */
  const out = {};
  for (const part of s.slice(prefix.length).split('&')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[goQueryUnescape(part.slice(0, i))] = goQueryUnescape(part.slice(i + 1));
  }
  out.se = Number(out.se);
  return out;
}

/**
 * Verify a SAS token (used by test fakes and diagnostics).
 * @param {string} token
 * @param {string|Buffer} key
 * @param {{now?: number, resourceUri?: string}} [opts]  now in ms
 * @returns {{ok: boolean, reason?: string, expiresAt?: number}}
 */
function verifySas(token, key, opts = {}) {
  let p;
  try {
    p = parseSas(token);
  } catch (e) {
    return { ok: false, reason: 'malformed' };
  }
  if (!p.sr || !p.sig || !Number.isFinite(p.se)) return { ok: false, reason: 'malformed' };
  if (opts.resourceUri && p.sr !== opts.resourceUri) return { ok: false, reason: 'resource mismatch' };
  const expected = parseSas(generateSas({ resourceUri: p.sr, key, expiry: p.se, keyName: p.skn })).sig;
  const a = Buffer.from(expected);
  const b = Buffer.from(p.sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad signature' };
  const now = opts.now ?? Date.now();
  if (p.se * 1000 <= now) return { ok: false, reason: 'expired', expiresAt: p.se * 1000 };
  return { ok: true, expiresAt: p.se * 1000 };
}

/**
 * Parse an IoT Hub / IoT Edge connection string.
 * `HostName=…;DeviceId=…;[ModuleId=…;]SharedAccessKey=…[;SharedAccessKeyName=…][;GatewayHostName=…][;x509=true]`
 * Splits on the first '=' of each segment, so base64 padding survives (as in the Go code).
 * @param {string} str
 */
function parseConnectionString(str) {
  /** @type {Record<string,string>} */
  const raw = {};
  for (const seg of String(str || '').split(';')) {
    const i = seg.indexOf('=');
    if (i < 0) continue;
    raw[seg.slice(0, i).trim()] = seg.slice(i + 1).trim();
  }
  const out = {
    hostName: raw.HostName,
    deviceId: raw.DeviceId,
    moduleId: raw.ModuleId || undefined,
    sharedAccessKey: raw.SharedAccessKey || undefined,
    sharedAccessKeyName: raw.SharedAccessKeyName || undefined,
    gatewayHostName: raw.GatewayHostName || undefined,
    x509: /^true$/i.test(raw.x509 || ''),
  };
  if (!out.hostName) throw Object.assign(new Error('connection string has no HostName'), { code: 'E_CONFIG', field: 'azureIotHub.connectionString' });
  if (!out.deviceId) throw Object.assign(new Error('connection string has no DeviceId'), { code: 'E_CONFIG', field: 'azureIotHub.connectionString' });
  return out;
}

module.exports = {
  goQueryEscape,
  goQueryUnescape,
  encodeValues,
  sasResourceUri,
  generateSas,
  parseSas,
  verifySas,
  parseConnectionString,
};
