'use strict';
/**
 * HiveMQ Cloud: username/password over TLS 8883 or WSS 8884 (/mqtt).
 */
const { resolveGenericAuth } = require('./generic');
const { identityMapper } = require('../topic-policy');
const { mkErr } = require('../util');

module.exports = {
  id: 'hivemq',
  label: 'HiveMQ Cloud',
  fields: ['host', 'transport', 'username', 'password', 'clientId', 'protocolVersion', 'keepalive', 'clean', 'sessionExpirySec', 'publish', 'will'],
  defaults: { protocolVersion: '5', transport: 'tls', keepalive: 60, clean: true, authMode: 'password' },
  locks(p) {
    const wss = p.transport === 'wss';
    return [
      { field: 'transport', value: { enum: ['tls', 'wss'] }, reason: 'HiveMQ Cloud only accepts TLS connections' },
      { field: 'port', value: wss ? 8884 : 8883, reason: wss ? 'HiveMQ Cloud WebSocket port' : 'HiveMQ Cloud MQTT/TLS port' },
      ...(wss ? [{ field: 'path', value: '/mqtt', reason: 'HiveMQ Cloud WebSocket path' }] : []),
    ];
  },
  constraints() {
    return { maxQos: 2, retain: 'allowed', protocolVersions: ['3.1.1', '5'], topicPolicy: 'free' };
  },
  async resolve(p, ctx) {
    if (!p.host) throw mkErr('E_CONFIG', 'host is required (your cluster URL, e.g. abc123.s1.eu.hivemq.cloud)', { field: 'host' });
    if (!p.username && p.authMode === 'password') throw mkErr('E_CONFIG', 'HiveMQ Cloud needs a username and password (Access Management credentials)', { field: 'username' });
    const auth = resolveGenericAuth(p, ctx);
    // HiveMQ Cloud requires SNI; mqtt.js sets servername from the host name.
    return { credentialSource: auth.credentialSource, mqttOptions: auth.mqttOptions, topicMapper: identityMapper({ kind: 'hivemq' }) };
  },
};
