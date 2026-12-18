'use strict';
/**
 * SigV4 presigned WebSocket URLs for AWS IoT Core (`wss://<endpoint>/mqtt?X-Amz-…`).
 *
 * AWS IoT wants the session token appended to the query *after* signing; it
 * must not be part of the canonical request.
 */
const aws4 = require('aws4');

const SERVICE = 'iotdevicegateway';

function amzDate(ms) {
  return new Date(ms).toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/**
 * Infer the region from an ATS endpoint, e.g. `abc-ats.iot.eu-west-1.amazonaws.com`.
 * @param {string} host
 * @returns {string|undefined}
 */
function regionFromEndpoint(host) {
  const m = /\.iot\.([a-z0-9-]+)\.amazonaws\.com(\.cn)?$/.exec(String(host || ''));
  return m ? m[1] : undefined;
}

/**
 * @param {object} o
 * @param {string} o.host  IoT data endpoint
 * @param {string} [o.region]  default: inferred from host
 * @param {{accessKeyId: string, secretAccessKey: string, sessionToken?: string}} o.credentials
 * @param {number} [o.now]  ms; default Date.now()
 * @param {number} [o.expiresSec]  X-Amz-Expires (default 86400, max 604800)
 * @param {string} [o.path]  default '/mqtt'
 * @param {number} [o.port]  added to the URL when not 443
 * @returns {string} wss URL
 */
function presignIotWssUrl({ host, region, credentials, now = Date.now(), expiresSec = 86400, path = '/mqtt', port }) {
  if (!host) throw Object.assign(new Error('SigV4: host is required'), { code: 'E_CREDENTIALS' });
  const reg = region || regionFromEndpoint(host);
  if (!reg) throw Object.assign(new Error('SigV4: region is required (could not infer it from the endpoint)'), { code: 'E_CONFIG', field: 'aws.region' });
  if (!credentials || !credentials.accessKeyId || !credentials.secretAccessKey) {
    throw Object.assign(new Error('SigV4: accessKeyId and secretAccessKey are required'), { code: 'E_CREDENTIALS' });
  }
  const q = `X-Amz-Date=${amzDate(now)}&X-Amz-Expires=${Math.min(604800, Math.max(1, Math.floor(expiresSec)))}`;
  const signed = aws4.sign(
    { host, path: `${path}?${q}`, service: SERVICE, region: reg, method: 'GET', signQuery: true },
    { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey },
  );
  let p = signed.path;
  if (credentials.sessionToken) p += `&X-Amz-Security-Token=${encodeURIComponent(credentials.sessionToken)}`;
  const portPart = port && port !== 443 ? `:${port}` : '';
  return `wss://${host}${portPart}${p}`;
}

module.exports = { presignIotWssUrl, regionFromEndpoint, SERVICE, amzDate };
