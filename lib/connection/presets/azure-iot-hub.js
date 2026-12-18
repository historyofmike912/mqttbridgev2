'use strict';
/**
 * Azure IoT Hub (device or module identity) over MQTT 3.1.1.
 *
 *  clientId  = deviceId | deviceId/moduleId
 *  username  = {hub}/{deviceId}[/{moduleId}]/?api-version=2021-04-12[&model-id=…]
 *  password  = SAS token for {hub}/devices/{deviceId}[/modules/{moduleId}] (sas mode)
 *  transport = TLS 8883, or wss 443 path /$iothub/websocket
 *  topics    = fixed: devices/{id}[/modules/{m}]/messages/events/{propertyBag}
 */
const { refreshingSource, staticSource } = require('../credential-source');
const { generateSas, sasResourceUri, parseConnectionString } = require('../credentials/sas');
const { azureIotHubMapper } = require('../topic-policy');
const { mkErr } = require('../util');

const API_VERSION = '2021-04-12';

/**
 * Merge the connection string with explicit fields (explicit fields win).
 * @param {any} p profile
 * @param {any} ctx
 */
async function identity(p, ctx) {
  const az = p.azureIotHub || {};
  let cs = {};
  if (az.connectionString) {
    cs = parseConnectionString(await ctx.getString(az.connectionString, 'azureIotHub.connectionString'));
  }
  const id = {
    hostName: az.hostName || cs.hostName,
    deviceId: az.deviceId || cs.deviceId,
    moduleId: az.moduleId || cs.moduleId,
    sharedAccessKeyName: az.sharedAccessKeyName || cs.sharedAccessKeyName,
    gatewayHostName: az.gatewayHostName || cs.gatewayHostName,
    sharedAccessKey: az.sharedAccessKey ? await ctx.getString(az.sharedAccessKey, 'azureIotHub.sharedAccessKey') : cs.sharedAccessKey,
    x509: cs.x509,
  };
  if (!id.hostName) throw mkErr('E_CONFIG', 'azureIotHub.hostName (or a connection string) is required', { field: 'azureIotHub.hostName' });
  if (!id.deviceId) throw mkErr('E_CONFIG', 'azureIotHub.deviceId (or a connection string) is required', { field: 'azureIotHub.deviceId' });
  return id;
}

/**
 * @param {{hostName: string, deviceId: string, moduleId?: string}} id
 * @param {string} [apiVersion]
 * @param {string} [modelId]
 */
function iotHubUsername(id, apiVersion = API_VERSION, modelId) {
  const path = `${id.hostName}/${id.deviceId}/${id.moduleId ? `${id.moduleId}/` : ''}`;
  return `${path}?api-version=${apiVersion}${modelId ? `&model-id=${encodeURIComponent(modelId)}` : ''}`;
}

function iotHubClientId(id) {
  return id.moduleId ? `${id.deviceId}/${id.moduleId}` : id.deviceId;
}

module.exports = {
  id: 'azure-iot-hub',
  label: 'Azure IoT Hub',
  fields: ['azureIotHub.connectionString', 'azureIotHub.authMode', 'azureIotHub.hostName', 'azureIotHub.deviceId', 'azureIotHub.moduleId', 'azureIotHub.sharedAccessKey', 'azureIotHub.transport', 'azureIotHub.sasTtlSec', 'tls.cert', 'tls.key', 'tls.ca', 'keepalive', 'clean', 'publish'],
  defaults: { protocolVersion: '3.1.1', keepalive: 60, clean: true, azureIotHub: { authMode: 'sas', transport: 'mqtt', sasTtlSec: 3600 } },
  locks(p) {
    const az = p.azureIotHub || {};
    const wss = az.transport === 'wss';
    return [
      { field: 'protocolVersion', value: '3.1.1', reason: 'IoT Hub supports MQTT 3.1.1 only' },
      { field: 'transport', value: wss ? 'wss' : 'tls', reason: wss ? 'IoT Hub MQTT over WebSocket' : 'IoT Hub requires TLS' },
      { field: 'port', value: wss ? 443 : 8883, reason: wss ? 'IoT Hub WebSocket port' : 'IoT Hub MQTT port' },
      ...(wss ? [{ field: 'path', value: '/$iothub/websocket', reason: 'IoT Hub WebSocket path' }] : []),
      { field: 'publish.qos', value: { max: 1 }, reason: 'IoT Hub closes the connection on QoS 2 publishes' },
      { field: 'publish.retain', value: false, reason: 'IoT Hub does not retain messages' },
      { field: 'clientId', value: '(derived from device/module ID)', derived: true, reason: 'IoT Hub requires the client ID to be the device ID (or deviceId/moduleId)' },
      { field: 'username', value: '(derived)', derived: true, reason: 'IoT Hub requires {hub}/{deviceId}/?api-version=…' },
      { field: 'will.retain', value: false, reason: 'IoT Hub does not retain messages' },
    ];
  },
  constraints() {
    return { maxQos: 1, retain: 'forbidden', protocolVersions: ['3.1.1'], maxPayloadBytes: 256 * 1024, maxSubscriptions: 5, topicPolicy: 'fixed' };
  },
  async resolve(p, ctx) {
    const az = p.azureIotHub || {};
    const id = await identity(p, ctx);
    const mode = az.authMode || (id.x509 ? 'x509' : 'sas');
    const username = iotHubUsername(id, az.apiVersion || API_VERSION, az.modelId);
    const out = {
      host: id.gatewayHostName || id.hostName,
      clientId: iotHubClientId(id),
      identity: { hostName: id.hostName, deviceId: id.deviceId, moduleId: id.moduleId, gatewayHostName: id.gatewayHostName },
      topicMapper: azureIotHubMapper({
        deviceId: id.deviceId,
        moduleId: id.moduleId,
        topicProperty: az.topicProperty || 'topic',
        contentType: az.contentType ?? 'application/json',
        contentEncoding: az.contentEncoding ?? 'utf-8',
      }),
      mqttOptions: {},
    };
    if (mode === 'x509') {
      if (!p.tls || (!p.tls.cert && !p.tls.pfx)) throw mkErr('E_CONFIG', 'x509 authentication needs tls.cert and tls.key', { field: 'tls.cert' });
      out.credentialSource = staticSource({ username }, 'x509');
      return out;
    }
    if (!id.sharedAccessKey) throw mkErr('E_CONFIG', 'SAS authentication needs a SharedAccessKey (connection string or azureIotHub.sharedAccessKey)', { field: 'azureIotHub.sharedAccessKey' });
    const ttl = az.sasTtlSec || 3600;
    const resourceUri = sasResourceUri(id.hostName, id.deviceId, id.moduleId);
    out.credentialSource = refreshingSource({
      kind: 'sas',
      clock: ctx.clock,
      refreshRatio: ctx.refreshRatio,
      async generate(now) {
        // Re-read the key so a rotated secret file is picked up.
        const key = az.sharedAccessKey ? await ctx.getString(az.sharedAccessKey, 'azureIotHub.sharedAccessKey') : id.sharedAccessKey;
        const expiry = Math.floor(now / 1000) + ttl;
        return { username, password: generateSas({ resourceUri, key, expiry, keyName: id.sharedAccessKeyName }), expiresAt: expiry * 1000 };
      },
    });
    return out;
  },
  iotHubUsername,
  iotHubClientId,
  API_VERSION,
};
