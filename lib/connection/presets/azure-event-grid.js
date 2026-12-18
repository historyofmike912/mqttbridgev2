'use strict';
/**
 * Azure Event Grid namespace MQTT broker.
 *  x509        client certificate; username = client authentication name
 *  entra-jwt   MQTT 5, authenticationMethod OAUTH2-JWT, authenticationData = Entra access token
 *  custom-jwt  MQTT 5, authenticationMethod CUSTOM-JWT, authenticationData = JWT (signed here or supplied)
 *  webhook     username/password checked by the namespace's webhook
 */
const { refreshingSource, staticSource } = require('../credential-source');
const { jwtExpiresAt } = require('../credentials/jwt');
const { jwtSource } = require('./generic');
const { identityMapper } = require('../topic-policy');
const { mkErr } = require('../util');

const MODES = ['x509', 'entra-jwt', 'custom-jwt', 'webhook'];

/**
 * Client-credentials token from Entra ID.
 * @returns {Promise<{token: string, expiresAt: number}>}
 */
async function fetchEntraToken({ tenantId, clientId, clientSecret, scope, authorityHost }, { fetch: f = globalThis.fetch, now = Date.now() } = {}) {
  if (!tenantId || !clientId || !clientSecret) throw mkErr('E_CONFIG', 'Entra auth needs eventGrid.entra.tenantId, clientId and clientSecret (or a token)', { field: 'eventGrid.entra' });
  const url = `${(authorityHost || 'https://login.microsoftonline.com').replace(/\/$/, '')}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: scope || 'https://eventgrid.azure.net/.default' });
  const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch (e) {
    /* keep raw */
  }
  if (!res.ok || !json.access_token) {
    throw mkErr('E_CREDENTIALS', `Entra token request failed (${res.status}): ${json.error_description || json.error || text.slice(0, 200)}`, { auth: true });
  }
  const expiresAt = jwtExpiresAt(json.access_token) || now + (Number(json.expires_in) || 3600) * 1000;
  return { token: json.access_token, expiresAt };
}

module.exports = {
  id: 'azure-event-grid',
  label: 'Azure Event Grid (MQTT broker)',
  fields: ['eventGrid.hostname', 'eventGrid.authMode', 'clientId', 'eventGrid.authenticationName', 'tls.cert', 'tls.key', 'eventGrid.entra', 'eventGrid.customJwt', 'username', 'password', 'protocolVersion', 'keepalive', 'clean', 'sessionExpirySec', 'publish'],
  defaults: { protocolVersion: '5', transport: 'tls', keepalive: 60, clean: true, eventGrid: { authMode: 'x509' } },
  locks(p) {
    const mode = (p.eventGrid && p.eventGrid.authMode) || 'x509';
    const wss = p.transport === 'wss';
    const locks = [
      { field: 'keepalive', value: { max: 1160 }, reason: 'Event Grid disconnects clients whose keep-alive exceeds 1160 s' },
      { field: 'publish.qos', value: { max: 1 }, reason: 'Event Grid supports QoS 0 and 1 only' },
      { field: 'properties.userProperties', value: null, reason: 'Event Grid rejects CONNECT packets with user properties' },
      { field: 'transport', value: { enum: ['tls', 'wss'] }, reason: 'Event Grid requires TLS' },
      { field: 'port', value: wss ? 443 : 8883, reason: wss ? 'Event Grid WebSocket port' : 'Event Grid MQTT port' },
    ];
    if (wss) locks.push({ field: 'path', value: '/mqtt', reason: 'Event Grid WebSocket path' });
    if (mode === 'entra-jwt' || mode === 'custom-jwt') {
      locks.push({ field: 'protocolVersion', value: '5', reason: 'JWT authentication on Event Grid uses MQTT 5 enhanced authentication' });
    }
    return locks;
  },
  constraints(p) {
    const mode = (p.eventGrid && p.eventGrid.authMode) || 'x509';
    return {
      maxQos: 1,
      retain: 'allowed',
      protocolVersions: mode === 'entra-jwt' || mode === 'custom-jwt' ? ['5'] : ['3.1.1', '5'],
      maxPayloadBytes: 512 * 1024,
      topicPolicy: 'free',
    };
  },
  async resolve(p, ctx) {
    const eg = p.eventGrid || {};
    const mode = eg.authMode || 'x509';
    if (!MODES.includes(mode)) throw mkErr('E_CONFIG', `eventGrid.authMode must be one of ${MODES.join(', ')}`, { field: 'eventGrid.authMode' });
    const host = eg.hostname || p.host;
    if (!host) throw mkErr('E_CONFIG', 'eventGrid.hostname is required', { field: 'eventGrid.hostname' });
    const out = { host, topicMapper: identityMapper({ kind: 'azure-event-grid' }), mqttOptions: {} };

    if (mode === 'x509') {
      if (!p.tls || (!p.tls.cert && !p.tls.pfx)) throw mkErr('E_CONFIG', 'x509 authentication needs tls.cert and tls.key', { field: 'tls.cert' });
      out.credentialSource = staticSource({ username: eg.authenticationName || ctx.clientId }, 'x509');
    } else if (mode === 'webhook') {
      out.credentialSource = staticSource(async () => ({
        username: p.username || eg.authenticationName || ctx.clientId,
        password: p.password ? await ctx.getString(p.password, 'password') : undefined,
      }), 'webhook');
    } else if (mode === 'custom-jwt') {
      out.mqttOptions.properties = { authenticationMethod: 'CUSTOM-JWT' };
      out.credentialSource = jwtSource(eg.customJwt, ctx, { field: 'eventGrid.customJwt', sendAs: 'authenticationData', kind: 'custom-jwt' });
    } else {
      const en = eg.entra || {};
      out.mqttOptions.properties = { authenticationMethod: 'OAUTH2-JWT' };
      out.credentialSource = refreshingSource({
        kind: 'entra-jwt',
        clock: ctx.clock,
        refreshRatio: ctx.refreshRatio,
        async generate(now) {
          if (en.token) {
            const token = await ctx.getString(en.token, 'eventGrid.entra.token');
            return { authenticationData: Buffer.from(token), expiresAt: jwtExpiresAt(token) };
          }
          const { token, expiresAt } = await fetchEntraToken({
            tenantId: en.tenantId,
            clientId: en.clientId,
            clientSecret: await ctx.getString(en.clientSecret, 'eventGrid.entra.clientSecret'),
            scope: en.scope,
            authorityHost: en.authorityHost,
          }, { fetch: ctx.fetch, now });
          return { authenticationData: Buffer.from(token), expiresAt };
        },
      });
    }
    return out;
  },
  fetchEntraToken,
};
