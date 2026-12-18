'use strict';
/**
 * ClearBlade IoT Core (Google Cloud IoT Core compatible).
 *  clientId = projects/{project}/locations/{region}/registries/{registry}/devices/{device}
 *  username = 'unused'
 *  password = JWT {aud: projectId, iat, exp} signed RS256/ES256 with the device key
 *  host     = {region}-mqtt.clearblade.com (regional) or mqtt.2030.ltsapis.goog (LTS)
 */
const { jwtSource } = require('./generic');
const { clearbladeMapper } = require('../topic-policy');
const { mkErr } = require('../util');

const LTS_HOST = 'mqtt.2030.ltsapis.goog';

function clearbladeClientId({ projectId, region, registryId, deviceId }) {
  return `projects/${projectId}/locations/${region}/registries/${registryId}/devices/${deviceId}`;
}

function clearbladeHost({ region, endpoint }) {
  return endpoint === 'lts' ? LTS_HOST : `${region || 'us-central1'}-mqtt.clearblade.com`;
}

module.exports = {
  id: 'clearblade',
  label: 'ClearBlade IoT Core',
  fields: ['clearblade.projectId', 'clearblade.region', 'clearblade.registryId', 'clearblade.deviceId', 'clearblade.algorithm', 'clearblade.privateKey', 'clearblade.endpoint', 'clearblade.jwtTtlSec', 'port', 'tls.ca', 'keepalive', 'publish'],
  defaults: { protocolVersion: '3.1.1', transport: 'tls', port: 8883, keepalive: 60, clean: true, clearblade: { region: 'us-central1', algorithm: 'RS256', jwtTtlSec: 3600, endpoint: 'regional' } },
  locks() {
    return [
      { field: 'protocolVersion', value: '3.1.1', reason: 'ClearBlade IoT Core speaks MQTT 3.1.1' },
      { field: 'transport', value: 'tls', reason: 'ClearBlade IoT Core requires TLS' },
      { field: 'port', value: { enum: [8883, 443] }, reason: 'ClearBlade IoT Core listens on 8883 and 443' },
      { field: 'username', value: 'unused', reason: 'The username is ignored; the JWT password authenticates the device' },
      { field: 'clientId', value: '(derived)', derived: true, reason: 'Must be projects/{project}/locations/{region}/registries/{registry}/devices/{device}' },
      { field: 'publish.qos', value: { max: 1 }, reason: 'ClearBlade IoT Core supports QoS 0 and 1 only' },
      { field: 'publish.retain', value: false, reason: 'ClearBlade IoT Core does not support retained messages' },
    ];
  },
  constraints() {
    return { maxQos: 1, retain: 'forbidden', protocolVersions: ['3.1.1'], maxPayloadBytes: 256 * 1024, topicPolicy: 'templated' };
  },
  async resolve(p, ctx) {
    const cb = p.clearblade || {};
    for (const f of ['projectId', 'registryId', 'deviceId', 'privateKey']) {
      if (!cb[f]) throw mkErr('E_CONFIG', `clearblade.${f} is required`, { field: `clearblade.${f}` });
    }
    if (cb.algorithm && !['RS256', 'ES256'].includes(cb.algorithm)) throw mkErr('E_CONFIG', 'clearblade.algorithm must be RS256 or ES256', { field: 'clearblade.algorithm' });
    const region = cb.region || 'us-central1';
    const clientId = clearbladeClientId({ projectId: cb.projectId, region, registryId: cb.registryId, deviceId: cb.deviceId });
    return {
      host: p.host || clearbladeHost({ region, endpoint: cb.endpoint }), // explicit host overrides (private deployments, tests)
      clientId,
      topicMapper: clearbladeMapper(),
      credentialSource: jwtSource(
        { algorithm: cb.algorithm || 'RS256', privateKey: cb.privateKey, ttlSec: Math.min(cb.jwtTtlSec || 3600, 86400) },
        ctx,
        { field: 'clearblade', claims: { aud: cb.projectId }, username: 'unused', kind: 'clearblade-jwt' },
      ),
    };
  },
  clearbladeClientId,
  clearbladeHost,
  LTS_HOST,
};
