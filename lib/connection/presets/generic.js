'use strict';
/**
 * Generic MQTT broker: none, username/password, mTLS, JWT, MQTT 5 enhanced auth.
 * Also exports the shared auth helpers used by other presets.
 */
const { refreshingSource, staticSource } = require('../credential-source');
const { signJwt, jwtExpiresAt } = require('../credentials/jwt');
const { identityMapper } = require('../topic-policy');
const { mkErr, interpolate } = require('../util');

/**
 * Build a JWT credential source.
 * @param {object} jwtCfg   the profile's jwt block
 * @param {object} ctx      resolve context
 * @param {object} o
 * @param {string} o.field  profile path of jwtCfg
 * @param {Record<string, any>} [o.claims]  fixed claims (preset-derived)
 * @param {string} [o.username]  username to send alongside the token
 * @param {'password'|'username'|'authenticationData'} [o.sendAs]
 * @param {string} [o.kind]
 */
function jwtSource(jwtCfg, ctx, { field, claims = {}, username, sendAs, kind = 'jwt' }) {
  const cfg = jwtCfg || {};
  const as = sendAs || cfg.sendAs || 'password';
  if (!cfg.token && !cfg.privateKey) throw mkErr('E_CONFIG', `${field}: set privateKey (to sign tokens) or token`, { field: `${field}.privateKey` });
  return refreshingSource({
    kind,
    clock: ctx.clock,
    refreshRatio: ctx.refreshRatio,
    async generate(now) {
      let token;
      let expiresAt;
      if (cfg.token) {
        token = await ctx.getString(cfg.token, `${field}.token`);
        expiresAt = jwtExpiresAt(token);
      } else {
        const key = await ctx.get(cfg.privateKey, `${field}.privateKey`);
        const passphrase = cfg.passphrase ? await ctx.getString(cfg.passphrase, `${field}.passphrase`) : undefined;
        const iat = Math.floor(now / 1000);
        const exp = iat + (cfg.ttlSec || 3600);
        const vars = { now: iat, exp, clientId: ctx.clientId };
        const extra = {};
        for (const [k, v] of Object.entries(cfg.claims || {})) extra[k] = typeof v === 'string' ? interpolate(v, vars) : v;
        token = signJwt({ claims: { ...extra, ...claims, iat, exp }, key, algorithm: cfg.algorithm || 'RS256', header: cfg.header, passphrase });
        expiresAt = exp * 1000;
      }
      if (as === 'authenticationData') return { username, authenticationData: Buffer.from(token), expiresAt };
      if (as === 'username') return { username: token, expiresAt };
      return { username, password: token, expiresAt };
    },
  });
}

/**
 * Generic auth resolution shared by generic, hivemq and emqx.
 * @param {any} p   profile
 * @param {any} ctx
 * @param {{jwt?: any, jwtField?: string}} [o]
 */
function resolveGenericAuth(p, ctx, o = {}) {
  const mode = p.authMode || inferAuthMode(p, o.jwt);
  const out = { authMode: mode, mqttOptions: {} };
  switch (mode) {
    case 'none':
      out.credentialSource = staticSource({}, 'none');
      break;
    case 'x509':
      if (!p.tls || (!p.tls.cert && !p.tls.pfx)) throw mkErr('E_CONFIG', 'x509 authentication needs tls.cert and tls.key (or tls.pfx)', { field: 'tls.cert' });
      out.credentialSource = staticSource(async () => ({ username: p.username, password: p.password ? await ctx.getString(p.password, 'password') : undefined }), 'x509');
      break;
    case 'jwt':
      out.credentialSource = jwtSource(o.jwt || p.jwt, ctx, { field: o.jwtField || 'jwt', username: p.username });
      break;
    case 'enhanced': {
      if (p.protocolVersion !== '5') throw mkErr('E_CONFIG', 'enhanced authentication needs MQTT 5', { field: 'protocolVersion' });
      const ea = p.enhancedAuth || {};
      if (!ea.method) throw mkErr('E_CONFIG', 'enhancedAuth.method is required', { field: 'enhancedAuth.method' });
      out.mqttOptions.properties = { authenticationMethod: ea.method };
      out.credentialSource = staticSource(async () => {
        const d = ea.data ? await ctx.get(ea.data, 'enhancedAuth.data') : undefined;
        return {
          username: p.username,
          password: p.password ? await ctx.getString(p.password, 'password') : undefined,
          authenticationData: d == null ? undefined : Buffer.from(d),
        };
      }, 'enhanced');
      break;
    }
    case 'password':
    default:
      out.credentialSource = staticSource(async () => ({
        username: p.username,
        password: p.password ? await ctx.getString(p.password, 'password') : undefined,
      }), 'password');
  }
  return out;
}

function inferAuthMode(p, jwt) {
  if (jwt && (jwt.privateKey || jwt.token)) return 'jwt';
  if (p.jwt && (p.jwt.privateKey || p.jwt.token)) return 'jwt';
  if (p.enhancedAuth && p.enhancedAuth.method) return 'enhanced';
  if (p.username || p.password) return 'password';
  if (p.tls && (p.tls.cert || p.tls.pfx)) return 'x509';
  return 'none';
}

module.exports = {
  id: 'generic',
  label: 'Generic MQTT broker',
  fields: [
    'protocolVersion', 'transport', 'host', 'port', 'path', 'servers', 'clientId', 'keepalive', 'clean', 'sessionExpirySec',
    'authMode', 'username', 'password', 'jwt', 'enhancedAuth', 'tls', 'will', 'publish', 'properties', 'reconnect', 'proxy',
  ],
  defaults: { protocolVersion: '3.1.1', transport: 'tls', keepalive: 60, clean: true },
  locks() {
    return [];
  },
  constraints() {
    return { topicPolicy: 'free' };
  },
  async resolve(p, ctx) {
    if (!p.host) throw mkErr('E_CONFIG', 'host is required', { field: 'host' });
    const auth = resolveGenericAuth(p, ctx);
    return { credentialSource: auth.credentialSource, mqttOptions: auth.mqttOptions, topicMapper: identityMapper() };
  },
  jwtSource,
  resolveGenericAuth,
};
