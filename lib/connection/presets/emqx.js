'use strict';
/**
 * EMQX Cloud: username/password (or JWT) over TLS 8883 or WSS 8084 (/mqtt).
 */
const { resolveGenericAuth } = require('./generic');
const { identityMapper } = require('../topic-policy');
const { mkErr } = require('../util');

module.exports = {
  id: 'emqx',
  label: 'EMQX Cloud',
  fields: ['host', 'transport', 'authMode', 'username', 'password', 'emqx.jwt', 'emqx.deployment', 'clientId', 'protocolVersion', 'keepalive', 'clean', 'sessionExpirySec', 'tls.ca', 'publish', 'will'],
  defaults: { protocolVersion: '5', transport: 'tls', keepalive: 60, clean: true, emqx: { deployment: 'dedicated' } },
  locks(p) {
    const serverless = p.emqx && p.emqx.deployment === 'serverless';
    const wss = p.transport === 'wss';
    const locks = [];
    if (serverless) {
      locks.push({ field: 'transport', value: { enum: ['tls', 'wss'] }, reason: 'EMQX Serverless only accepts TLS and WSS' });
      locks.push({ field: 'authMode', value: 'password', reason: 'EMQX Serverless authenticates with username/password' });
    }
    if (p.transport === 'tls') locks.push({ field: 'port', value: 8883, reason: 'EMQX Cloud MQTT/TLS port' });
    if (wss) {
      locks.push({ field: 'port', value: 8084, reason: 'EMQX Cloud WSS port' });
      locks.push({ field: 'path', value: '/mqtt', reason: 'EMQX Cloud WebSocket path' });
    }
    return locks;
  },
  constraints() {
    return { maxQos: 2, retain: 'allowed', protocolVersions: ['3.1.1', '5'], maxPayloadBytes: 1024 * 1024, topicPolicy: 'free' };
  },
  async resolve(p, ctx) {
    if (!p.host) throw mkErr('E_CONFIG', 'host is required (deployment address from the EMQX Cloud console)', { field: 'host' });
    const jwt = p.emqx && p.emqx.jwt;
    const auth = resolveGenericAuth(p, ctx, { jwt, jwtField: 'emqx.jwt' });
    return { credentialSource: auth.credentialSource, mqttOptions: auth.mqttOptions, topicMapper: identityMapper({ kind: 'emqx' }) };
  },
};
