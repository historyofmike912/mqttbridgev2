'use strict';
/**
 * AWS IoT Core.
 *  x509-8883      device certificate, TLS 8883
 *  x509-443-alpn  device certificate, TLS 443, ALPN x-amzn-mqtt-ca
 *  custom-auth    custom authorizer, TLS 443, ALPN mqtt, authorizer params in the username query
 *  sigv4-wss      IAM credentials, presigned wss://…/mqtt URL via transformWsUrl
 */
const crypto = require('node:crypto');
const { refreshingSource, staticSource } = require('../credential-source');
const { presignIotWssUrl, regionFromEndpoint } = require('../credentials/sigv4');
const { awsMapper } = require('../topic-policy');
const { mkErr } = require('../util');

const MODES = ['x509-8883', 'x509-443-alpn', 'custom-auth', 'sigv4-wss'];

/**
 * Username for a custom-authorizer connection:
 * `username?x-amz-customauthorizer-name=NAME&x-amz-customauthorizer-signature=SIG&TOKENKEY=TOKEN`
 */
function customAuthUsername({ username, authorizerName, tokenKeyName, token, signature }) {
  const q = [];
  if (authorizerName) q.push(`x-amz-customauthorizer-name=${encodeURIComponent(authorizerName)}`);
  if (signature) q.push(`x-amz-customauthorizer-signature=${encodeURIComponent(signature)}`);
  if (tokenKeyName && token != null) q.push(`${encodeURIComponent(tokenKeyName)}=${encodeURIComponent(token)}`);
  return `${username || ''}${q.length ? '?' + q.join('&') : ''}`;
}

/** RSA-SHA256 signature of the token value (authorizers with signing enabled). */
function signAuthorizerToken(token, keyPem) {
  return crypto.sign('sha256', Buffer.from(token), crypto.createPrivateKey(keyPem)).toString('base64');
}

module.exports = {
  id: 'aws-iot',
  label: 'AWS IoT Core',
  fields: ['aws.endpoint', 'aws.region', 'aws.authMode', 'clientId', 'tls.cert', 'tls.key', 'tls.ca', 'aws.customAuth', 'aws.sigv4', 'protocolVersion', 'keepalive', 'clean', 'publish', 'will'],
  defaults: { protocolVersion: '3.1.1', keepalive: 60, clean: true, aws: { authMode: 'x509-8883' } },
  locks(p) {
    const mode = (p.aws && p.aws.authMode) || 'x509-8883';
    const locks = [
      { field: 'publish.qos', value: { max: 1 }, reason: 'AWS IoT Core does not support QoS 2' },
      { field: 'keepalive', value: { min: 30, max: 1200 }, reason: 'AWS IoT Core accepts keep-alive between 30 and 1200 s' },
    ];
    if (mode === 'x509-8883') {
      locks.push({ field: 'transport', value: 'tls', reason: 'Certificate authentication uses MQTT over TLS' });
      locks.push({ field: 'port', value: 8883, reason: 'Certificate authentication on the standard MQTT/TLS port' });
    } else if (mode === 'x509-443-alpn') {
      locks.push({ field: 'transport', value: 'tls', reason: 'Certificate authentication uses MQTT over TLS' });
      locks.push({ field: 'port', value: 443, reason: 'Port 443 needs ALPN x-amzn-mqtt-ca' });
      locks.push({ field: 'tls.alpn', value: ['x-amzn-mqtt-ca'], reason: 'AWS IoT selects MQTT with certificate auth on 443 by ALPN' });
    } else if (mode === 'custom-auth') {
      locks.push({ field: 'transport', value: 'tls', reason: 'Custom authorizers use MQTT over TLS on 443' });
      locks.push({ field: 'port', value: 443, reason: 'Custom authentication over MQTT requires port 443' });
      locks.push({ field: 'tls.alpn', value: ['mqtt'], reason: 'Custom authentication over MQTT requires ALPN mqtt' });
    } else if (mode === 'sigv4-wss') {
      locks.push({ field: 'transport', value: 'wss', reason: 'SigV4 authentication uses MQTT over WebSocket' });
      locks.push({ field: 'port', value: 443, reason: 'AWS IoT WebSocket endpoint' });
      locks.push({ field: 'path', value: '/mqtt', reason: 'AWS IoT WebSocket path' });
    }
    return locks;
  },
  constraints() {
    return { maxQos: 1, retain: 'allowed', protocolVersions: ['3.1.1', '5'], maxPayloadBytes: 128 * 1024, maxSubscriptions: 50, topicPolicy: 'validated' };
  },
  async resolve(p, ctx) {
    const aws = p.aws || {};
    const mode = aws.authMode || 'x509-8883';
    if (!MODES.includes(mode)) throw mkErr('E_CONFIG', `aws.authMode must be one of ${MODES.join(', ')}`, { field: 'aws.authMode' });
    const host = aws.endpoint || p.host;
    if (!host) throw mkErr('E_CONFIG', 'aws.endpoint (device data endpoint) is required', { field: 'aws.endpoint' });
    const out = { host, topicMapper: awsMapper(), mqttOptions: {} };

    if (mode === 'x509-8883' || mode === 'x509-443-alpn') {
      if (!p.tls || (!p.tls.cert && !p.tls.pfx)) throw mkErr('E_CONFIG', 'certificate authentication needs tls.cert and tls.key', { field: 'tls.cert' });
      out.credentialSource = staticSource({}, 'x509');
      return out;
    }

    if (mode === 'custom-auth') {
      const ca = aws.customAuth || {};
      out.credentialSource = staticSource(async () => {
        const token = ca.token ? await ctx.getString(ca.token, 'aws.customAuth.token') : undefined;
        let signature;
        if (ca.signingKey) {
          if (token == null) throw mkErr('E_CONFIG', 'aws.customAuth.token is required when signingKey is set', { field: 'aws.customAuth.token' });
          signature = signAuthorizerToken(token, await ctx.get(ca.signingKey, 'aws.customAuth.signingKey'));
        }
        return {
          username: customAuthUsername({ username: ca.username, authorizerName: ca.authorizerName, tokenKeyName: ca.tokenKeyName, token, signature }),
          password: ca.password ? await ctx.getString(ca.password, 'aws.customAuth.password') : undefined,
        };
      }, 'custom-auth');
      return out;
    }

    // sigv4-wss
    const sv = aws.sigv4 || {};
    const region = aws.region || regionFromEndpoint(host);
    if (!region) throw mkErr('E_CONFIG', 'aws.region is required (it could not be inferred from the endpoint)', { field: 'aws.region' });
    const env = ctx.env || process.env;
    let latestCreds = null;
    async function readCreds() {
      const c = {
        accessKeyId: (await ctx.getString(sv.accessKeyId, 'aws.sigv4.accessKeyId')) || env.AWS_ACCESS_KEY_ID,
        secretAccessKey: (await ctx.getString(sv.secretAccessKey, 'aws.sigv4.secretAccessKey')) || env.AWS_SECRET_ACCESS_KEY,
        sessionToken: (await ctx.getString(sv.sessionToken, 'aws.sigv4.sessionToken')) || env.AWS_SESSION_TOKEN,
        expiration: (await ctx.getString(sv.expiration, 'aws.sigv4.expiration')) || env.AWS_CREDENTIAL_EXPIRATION,
      };
      if (!c.accessKeyId || !c.secretAccessKey) throw mkErr('E_CREDENTIALS', 'SigV4 needs aws.sigv4.accessKeyId and secretAccessKey (or AWS_* environment variables)', { field: 'aws.sigv4.accessKeyId' });
      latestCreds = c;
      return c;
    }
    const source = refreshingSource({
      kind: 'sigv4',
      clock: ctx.clock,
      refreshRatio: ctx.refreshRatio,
      // Re-read rotated temporary credentials in the background so a reconnect
      // never waits on (or fails because of) stale keys.
      background: { intervalMs: (sv.refreshIntervalSec || 900) * 1000, run: async () => { await readCreds(); } },
      async generate(now) {
        // Re-read on every signing so rotated files are picked up; fall back to the
        // last good set (from the background refresh) if the read fails transiently.
        let fresh;
        try {
          fresh = await readCreds();
        } catch (e) {
          if (!latestCreds || isExpiring(latestCreds, now)) throw e;
          fresh = latestCreds;
        }
        const wsUrl = presignIotWssUrl({ host, region, credentials: fresh, now, expiresSec: sv.urlExpiresSec || 86400 });
        const exp = fresh.expiration ? Date.parse(fresh.expiration) : NaN;
        return { wsUrl, expiresAt: Number.isFinite(exp) ? exp : null };
      },
    });
    out.credentialSource = source;
    // mqtt.js calls transformWsUrl synchronously on each (re)connect; MqttConnection
    // also substitutes credentials.wsUrl, this is the fallback for direct mqtt.js use.
    out.mqttOptions.transformWsUrl = (url) => {
      const cur = source.current && source.current();
      return cur && cur.wsUrl ? cur.wsUrl : url;
    };
    return out;
  },
  customAuthUsername,
  signAuthorizerToken,
};

function isExpiring(c, now) {
  if (!c.expiration) return false;
  const t = Date.parse(c.expiration);
  return Number.isFinite(t) && t - now < 5 * 60 * 1000;
}
