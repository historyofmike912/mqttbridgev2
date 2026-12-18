// Connection providers: labels, defaults, locks, and a built-in fallback profile schema
// used until lib/connection/profile.schema.json exists (plan §7). Pure.

export const PROVIDERS = [
  { id: 'generic', label: 'Generic MQTT', hint: 'Any MQTT 3.1.1 / 5 broker (mosquitto, EMQX, VerneMQ, …)' },
  { id: 'aws-iot', label: 'AWS IoT Core', hint: 'X.509 on 8883, ALPN on 443, custom authorizer or SigV4 over WSS' },
  { id: 'azure-iot-hub', label: 'Azure IoT Hub', hint: 'Device identity with SAS key or X.509; MQTT 3.1.1, fixed topics' },
  { id: 'azure-event-grid', label: 'Azure Event Grid', hint: 'Event Grid MQTT broker: X.509, Entra ID or custom JWT' },
  { id: 'clearblade', label: 'ClearBlade IoT Core', hint: 'JWT (RS256/ES256) as password; Google IoT Core compatible' },
  { id: 'hivemq', label: 'HiveMQ Cloud', hint: 'Username/password over TLS 8883 or WSS' },
  { id: 'emqx', label: 'EMQX Cloud', hint: 'Username/password or JWT over TLS 8883 or WSS' },
];

export const providerLabel = (id) => (PROVIDERS.find((p) => p.id === id) || { label: id || 'Generic MQTT' }).label;

const secret = (title, description, extra = {}) => ({ type: 'object', 'x-secret': true, title, description, properties: { secretRef: { type: 'string' } }, ...extra });

/** Fallback connection profile schema (subset of lib/connection/profile.schema.json, plan §7). */
export const FALLBACK_PROFILE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'Connection profile',
  type: 'object',
  required: ['id', 'provider', 'host'],
  properties: {
    id: { type: 'string', title: 'ID', pattern: '^[a-z0-9][a-z0-9_-]*$', description: 'File name: local/connections/<id>.json', readOnly: true },
    name: { type: 'string', title: 'Display name' },
    provider: { type: 'string', title: 'Provider', enum: PROVIDERS.map((p) => p.id), readOnly: true },
    host: { type: 'string', title: 'Host', description: 'Broker hostname or IP', 'x-order': 1 },
    port: { type: 'integer', title: 'Port', minimum: 1, maximum: 65535, default: 8883, 'x-order': 2 },
    transport: { type: 'string', title: 'Transport', enum: ['tcp', 'tls', 'ws', 'wss'], default: 'tls', 'x-order': 3 },
    path: { type: 'string', title: 'WebSocket path', default: '/mqtt', 'x-show-if': { transport: ['ws', 'wss'] }, 'x-order': 4 },
    protocolVersion: { type: 'string', title: 'MQTT version', enum: ['3.1.1', '5'], default: '5', 'x-order': 5 },
    clientId: { type: 'string', title: 'Client ID', description: 'Template; e.g. nf-{{ site.id }}-{{ integration.id }}', 'x-order': 6 },
    username: { type: 'string', title: 'Username', 'x-order': 7 },
    password: secret('Password', 'Stored in local/secrets; never shown again', { 'x-order': 8 }),
    keepalive: { type: 'integer', title: 'Keepalive (s)', minimum: 0, maximum: 65535, default: 60, 'x-advanced': true },
    clean: { type: 'boolean', title: 'Clean session / clean start', default: true, 'x-advanced': true },
    sessionExpiry: { type: 'integer', title: 'Session expiry (s)', minimum: 0, description: 'MQTT 5 only', 'x-advanced': true, 'x-show-if': { protocolVersion: '5' } },
    connectTimeoutMs: { type: 'integer', title: 'Connect timeout (ms)', minimum: 1000, default: 30000, 'x-advanced': true },
    servers: { type: 'array', items: { type: 'string' }, title: 'Failover servers', description: 'host:port, comma separated', 'x-advanced': true },
    tls: {
      type: 'object', title: 'TLS',
      properties: {
        ca: secret('CA certificate', 'PEM bundle used to verify the broker. Empty = system roots'),
        cert: secret('Client certificate', 'PEM, for mutual TLS / X.509 auth'),
        key: secret('Client private key', 'PEM private key matching the client certificate'),
        passphrase: secret('Key passphrase', 'Only for encrypted private keys', { 'x-advanced': true }),
        servername: { type: 'string', title: 'SNI server name', 'x-advanced': true },
        alpn: { type: 'array', items: { type: 'string' }, title: 'ALPN protocols', 'x-advanced': true },
        minVersion: { type: 'string', title: 'Minimum TLS version', enum: ['TLSv1.2', 'TLSv1.3'], default: 'TLSv1.2', 'x-advanced': true },
        insecureSkipVerify: { type: 'boolean', title: 'Skip certificate verification', description: 'Insecure. For lab brokers only.', default: false, 'x-advanced': true },
      },
    },
    aws: {
      type: 'object', title: 'AWS IoT Core', 'x-provider': 'aws-iot',
      properties: {
        authMode: { type: 'string', title: 'Authentication', enum: ['x509', 'x509-alpn-443', 'custom-authorizer', 'sigv4-wss'], 'x-enum-labels': ['X.509 (8883)', 'X.509 via ALPN (443)', 'Custom authorizer', 'SigV4 over WSS'], default: 'x509' },
        region: { type: 'string', title: 'Region', examples: ['us-east-1'] },
        authorizerName: { type: 'string', title: 'Authorizer name', 'x-show-if': { 'aws.authMode': 'custom-authorizer' } },
        accessKeyId: { type: 'string', title: 'Access key ID', 'x-show-if': { 'aws.authMode': 'sigv4-wss' } },
        secretAccessKey: secret('Secret access key', 'IAM secret key', { 'x-show-if': { 'aws.authMode': 'sigv4-wss' } }),
      },
    },
    azureIotHub: {
      type: 'object', title: 'Azure IoT Hub', 'x-provider': 'azure-iot-hub',
      properties: {
        hostName: { type: 'string', title: 'Hub host name', examples: ['myhub.azure-devices.net'] },
        deviceId: { type: 'string', title: 'Device ID' },
        authMode: { type: 'string', title: 'Authentication', enum: ['sas', 'x509'], 'x-enum-labels': ['Shared access key (SAS)', 'X.509 certificate'], default: 'sas' },
        sharedAccessKey: secret('Device primary key', 'Base64 device key; SAS tokens are minted from it', { 'x-show-if': { 'azureIotHub.authMode': 'sas' } }),
        sasTtlSec: { type: 'integer', title: 'SAS token lifetime (s)', minimum: 300, default: 3600, 'x-advanced': true, 'x-show-if': { 'azureIotHub.authMode': 'sas' } },
      },
    },
    eventGrid: {
      type: 'object', title: 'Azure Event Grid', 'x-provider': 'azure-event-grid',
      properties: {
        authMode: { type: 'string', title: 'Authentication', enum: ['x509', 'entra-jwt', 'custom-jwt'], 'x-enum-labels': ['X.509 certificate', 'Microsoft Entra ID JWT', 'Custom JWT'], default: 'x509' },
        clientAuthName: { type: 'string', title: 'Client authentication name' },
        tenantId: { type: 'string', title: 'Entra tenant ID', 'x-show-if': { 'eventGrid.authMode': 'entra-jwt' } },
        appClientId: { type: 'string', title: 'App (client) ID', 'x-show-if': { 'eventGrid.authMode': 'entra-jwt' } },
        clientSecret: secret('Client secret', 'Entra app secret', { 'x-show-if': { 'eventGrid.authMode': 'entra-jwt' } }),
        jwt: secret('Custom JWT / signing key', 'Custom JWT signing material', { 'x-show-if': { 'eventGrid.authMode': 'custom-jwt' } }),
      },
    },
    clearblade: {
      type: 'object', title: 'ClearBlade IoT Core', 'x-provider': 'clearblade',
      properties: {
        projectId: { type: 'string', title: 'Project ID' },
        region: { type: 'string', title: 'Region', default: 'us-central1' },
        registryId: { type: 'string', title: 'Registry ID' },
        deviceId: { type: 'string', title: 'Device ID' },
        algorithm: { type: 'string', title: 'JWT algorithm', enum: ['RS256', 'ES256'], default: 'RS256' },
        privateKey: secret('Device private key', 'PEM key used to sign the JWT password'),
        jwtTtlSec: { type: 'integer', title: 'JWT lifetime (s)', minimum: 60, maximum: 86400, default: 3600, 'x-advanced': true },
      },
    },
    emqx: {
      type: 'object', title: 'EMQX Cloud', 'x-provider': 'emqx',
      properties: {
        authMode: { type: 'string', title: 'Authentication', enum: ['password', 'jwt'], default: 'password' },
        jwtSecret: secret('JWT signing secret', 'HMAC secret for EMQX JWT auth', { 'x-show-if': { 'emqx.authMode': 'jwt' } }),
      },
    },
    will: {
      type: 'object', title: 'Last Will', 'x-advanced': true,
      properties: {
        topic: { type: 'string', title: 'Will topic', description: 'Usually set by the protocol (e.g. Sparkplug NDEATH)' },
        payload: { type: 'string', title: 'Will payload' },
        qos: { type: 'integer', title: 'Will QoS', enum: [0, 1, 2] },
        retain: { type: 'boolean', title: 'Will retain' },
      },
    },
    publish: {
      type: 'object', title: 'Publishing',
      properties: {
        qos: { type: 'integer', title: 'Default QoS', enum: [0, 1, 2], default: 1 },
        retain: { type: 'boolean', title: 'Retain by default', default: false },
      },
    },
    reconnect: {
      type: 'object', title: 'Reconnect', 'x-advanced': true,
      properties: {
        initialDelayMs: { type: 'integer', title: 'Initial backoff (ms)', minimum: 100, default: 1000 },
        maxDelayMs: { type: 'integer', title: 'Max backoff (ms)', minimum: 1000, default: 120000 },
      },
    },
    proxy: {
      type: 'object', title: 'Proxy', 'x-advanced': true,
      properties: { url: { type: 'string', title: 'Proxy URL', description: 'socks5:// or http(s)://' } },
    },
  },
};

/** Default values written when a provider is chosen for a new profile. */
export const PROVIDER_DEFAULTS = {
  generic: { transport: 'tls', port: 8883, protocolVersion: '5' },
  'aws-iot': { transport: 'tls', port: 8883, protocolVersion: '5', aws: { authMode: 'x509' } },
  'azure-iot-hub': { transport: 'tls', port: 8883, protocolVersion: '3.1.1', azureIotHub: { authMode: 'sas' }, publish: { qos: 1, retain: false } },
  'azure-event-grid': { transport: 'tls', port: 8883, protocolVersion: '5', eventGrid: { authMode: 'x509' } },
  clearblade: { transport: 'tls', port: 8883, protocolVersion: '3.1.1', host: 'us-central1-mqtt.clearblade.com', clearblade: { region: 'us-central1', algorithm: 'RS256' } },
  hivemq: { transport: 'tls', port: 8883, protocolVersion: '5' },
  emqx: { transport: 'tls', port: 8883, protocolVersion: '5', emqx: { authMode: 'password' } },
};

const lock = (field, value, reason) => ({ field, value, reason });

/**
 * Locks for a profile: fields the provider derives or forbids, with the reason.
 * Mirrors lib/connection presets (resolveConnection().locks); the server is authoritative.
 * @param {object} p profile
 * @returns {{field: string, value: any, reason: string}[]}
 */
export function providerLocks(p) {
  const L = [];
  const prov = p?.provider || 'generic';
  if (prov !== 'generic') L.push(lock('tls.insecureSkipVerify', false, 'Cloud brokers require certificate verification'));
  switch (prov) {
    case 'aws-iot': {
      const mode = p.aws?.authMode || 'x509';
      if (mode === 'x509') { L.push(lock('transport', 'tls', 'X.509 uses MQTT over TLS'), lock('port', 8883, 'AWS IoT X.509 endpoint')); }
      if (mode === 'x509-alpn-443') {
        L.push(lock('transport', 'tls', 'ALPN mode uses TLS'), lock('port', 443, 'ALPN mode connects on 443'), lock('tls.alpn', ['x-amzn-mqtt-ca'], 'Required ALPN for X.509 on 443'));
      }
      if (mode === 'sigv4-wss') {
        L.push(lock('transport', 'wss', 'SigV4 signs the WebSocket URL'), lock('port', 443, 'AWS IoT WSS endpoint'), lock('path', '/mqtt', 'AWS IoT WebSocket path'));
        L.push(lock('username', undefined, 'Not used with SigV4'), lock('password', undefined, 'Not used with SigV4'));
      }
      if (mode === 'custom-authorizer') L.push(lock('port', 443, 'Custom authorizers connect on 443'), lock('tls.alpn', ['mqtt'], 'Custom authorizer ALPN'));
      break;
    }
    case 'azure-iot-hub': {
      const hub = p.azureIotHub || {};
      L.push(lock('protocolVersion', '3.1.1', 'IoT Hub supports MQTT 3.1.1 only'));
      if (hub.hostName) L.push(lock('host', hub.hostName, 'Derived from the hub host name'));
      if (hub.deviceId) L.push(lock('clientId', hub.deviceId, 'IoT Hub requires client ID = device ID'));
      if (hub.hostName && hub.deviceId) L.push(lock('username', `${hub.hostName}/${hub.deviceId}/?api-version=2021-04-12`, 'Derived: {hub}/{device}/?api-version=2021-04-12'));
      if ((hub.authMode || 'sas') === 'sas') L.push(lock('password', undefined, 'A SAS token is generated from the device key'));
      else L.push(lock('password', undefined, 'Not used with X.509'));
      if (p.transport === 'wss') L.push(lock('port', 443, 'IoT Hub WSS endpoint'), lock('path', '/$iothub/websocket', 'IoT Hub WebSocket path'));
      else L.push(lock('transport', p.transport === 'wss' ? 'wss' : 'tls', 'IoT Hub requires TLS'), lock('port', 8883, 'IoT Hub MQTT endpoint'));
      L.push(lock('publish.retain', false, 'IoT Hub does not support retained messages'));
      if (p.publish?.qos === 2) L.push(lock('publish.qos', 1, 'IoT Hub does not support QoS 2'));
      L.push(lock('will.retain', false, 'IoT Hub does not support retained messages'));
      break;
    }
    case 'azure-event-grid': {
      const mode = p.eventGrid?.authMode || 'x509';
      if (mode !== 'x509') L.push(lock('protocolVersion', '5', 'JWT authentication requires MQTT 5 enhanced auth'), lock('password', undefined, 'The JWT is fetched and sent automatically'));
      if (p.eventGrid?.clientAuthName) L.push(lock('username', p.eventGrid.clientAuthName, 'Derived from the client authentication name'));
      L.push(lock('transport', p.transport === 'wss' ? 'wss' : 'tls', 'Event Grid requires TLS'));
      break;
    }
    case 'clearblade': {
      const c = p.clearblade || {};
      L.push(lock('protocolVersion', '3.1.1', 'ClearBlade IoT Core speaks MQTT 3.1.1'));
      L.push(lock('username', 'unused', 'ClearBlade ignores the username'));
      L.push(lock('password', undefined, 'A JWT is signed with the device key on every reconnect'));
      if (c.projectId && c.registryId && c.deviceId) {
        L.push(lock('clientId', `projects/${c.projectId}/locations/${c.region || 'us-central1'}/registries/${c.registryId}/devices/${c.deviceId}`, 'Derived from project, region, registry and device'));
      }
      L.push(lock('transport', 'tls', 'ClearBlade requires TLS'));
      break;
    }
    case 'hivemq':
    case 'emqx':
      if (p.transport === 'tcp' || p.transport === 'ws') L.push(lock('transport', 'tls', 'Cloud brokers require TLS'));
      if (prov === 'emqx' && p.emqx?.authMode === 'jwt') L.push(lock('password', undefined, 'A JWT is generated from the signing secret'));
      break;
    default:
      break;
  }
  return L;
}

/** Merge locks: the later list (e.g. from the server or schema) wins per field. */
export function mergeLocks(...lists) {
  const m = new Map();
  for (const list of lists) for (const l of list || []) m.set(l.field, l);
  return [...m.values()];
}

/**
 * Locks declared by a schema under `x-locks: {provider: [{field, value, reason}]}` (optional extension).
 */
export function schemaLocks(schema, provider) {
  const x = schema && schema['x-locks'];
  if (!x || !provider) return [];
  return x[provider] || [];
}

/**
 * Check a connection profile against a protocol's connection constraints (format §3).
 * @returns {string[]} problems
 */
export function checkConstraints(profile, constraints) {
  const out = [];
  if (!profile || !constraints) return out;
  const pv = profile.protocolVersion || '5';
  const versions = constraints.protocolVersions || constraints.protocolVersion;
  if (versions && ![].concat(versions).map(String).includes(String(pv))) out.push(`protocol requires MQTT ${[].concat(versions).join(' or ')}, connection uses ${pv}`);
  const qos = profile.publish?.qos ?? 1;
  if (constraints.minQos !== undefined && qos < constraints.minQos) out.push(`protocol requires QoS ≥ ${constraints.minQos}, connection default is ${qos}`);
  if (constraints.maxQos !== undefined && qos > constraints.maxQos) out.push(`protocol allows QoS ≤ ${constraints.maxQos}, connection default is ${qos}`);
  if (constraints.retain === 'forbidden' && profile.publish?.retain) out.push('protocol forbids retained messages');
  if (constraints.providers && !constraints.providers.includes(profile.provider || 'generic')) out.push(`protocol does not support provider ${profile.provider}`);
  return out;
}
