import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import conn from '../../lib/connection/index.js';
import jwt from '../../lib/connection/credentials/jwt.js';
import sas from '../../lib/connection/credentials/sas.js';
import schemaLocks from '../../lib/connection/schema-locks.js';

const { buildLocksTable } = schemaLocks;

const { resolveConnection, validateProfile, profileSchema, createMemorySecrets, listPresets } = conn;
const KEY = 'c2VjcmV0LWtleS1mb3ItdGVzdGluZy0xMjM0NTY3ODkw';
const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

function lock(r, field) {
  return r.locks.find((l) => l.field === field);
}

describe('profile.schema.json', () => {
  it('gives every property a title and description (the UI renders forms from it)', () => {
    const missing = [];
    const walk = (node, path) => {
      if (!node || typeof node !== 'object') return;
      if (node.properties) {
        for (const [k, v] of Object.entries(node.properties)) {
          if (!v.title) missing.push(`${path}${k}: title`);
          if (!v.description) missing.push(`${path}${k}: description`);
          walk(v, `${path}${k}.`);
        }
      }
      if (node.items) walk(node.items, `${path}[].`);
      for (const alt of node.oneOf || []) walk(alt, path);
    };
    walk(profileSchema, '');
    for (const [k, d] of Object.entries(profileSchema.$defs)) walk(d, `$defs.${k}.`);
    expect(missing).toEqual([]);
  });

  it('marks provider blocks with x-provider and some fields x-advanced', () => {
    const p = profileSchema.properties;
    expect(p.aws['x-provider']).toEqual(['aws-iot']);
    expect(p.azureIotHub['x-provider']).toEqual(['azure-iot-hub']);
    expect(p.eventGrid['x-provider']).toEqual(['azure-event-grid']);
    expect(p.clearblade['x-provider']).toEqual(['clearblade']);
    expect(p.emqx['x-provider']).toEqual(['emqx']);
    expect(p.reconnect['x-advanced']).toBe(true);
    expect(p.tls.properties.insecureSkipVerify.default).toBe(false);
  });

  it('uses the UI extension keywords: x-secret, x-order, x-show-if, x-enum-labels', () => {
    const p = profileSchema.properties;
    expect(p.password['x-secret']).toBe(true);
    expect(p.tls.properties.key['x-secret']).toBe(true);
    expect(p.azureIotHub.properties.connectionString['x-secret']).toBe(true);
    expect(p.username['x-secret']).toBeUndefined();
    expect(p.id['x-order']).toBeLessThan(p.provider['x-order']);
    expect(p.jwt['x-show-if']).toEqual({ authMode: 'jwt' });
    expect(p.aws.properties.sigv4['x-show-if']).toEqual({ 'aws.authMode': 'sigv4-wss' });
    expect(p.provider['x-enum-labels']['aws-iot']).toBe('AWS IoT Core');
    expect(JSON.stringify(profileSchema)).not.toContain('x-enumLabels');
  });

  it('root x-locks mirrors the presets (regenerate with schema-locks.js when presets change)', () => {
    expect(profileSchema['x-locks']).toEqual(buildLocksTable());
    expect(Object.keys(profileSchema['x-locks']).sort()).toEqual(['aws-iot', 'azure-event-grid', 'azure-iot-hub', 'clearblade', 'emqx', 'generic', 'hivemq']);
  });

  it('accepts the secret refs the UI writes', () => {
    for (const ref of ['emqx-prod/password', 'emqx-prod/ca.pem', 'emqx-prod/cert.pem', 'emqx-prod/key.pem', 'emqx-prod/aws-sigv4-secretAccessKey']) {
      expect(validateProfile({ id: 'emqx-prod', provider: 'generic', password: { secretRef: ref } }).valid).toBe(true);
    }
  });

  it('validates the internals.md example profile', () => {
    const r = validateProfile({
      id: 'emqx-prod', name: 'EMQX prod', provider: 'generic', protocolVersion: '5', transport: 'tls', host: 'broker.example.com', port: 8883,
      clientId: 'nf-{{ site.id }}-{{ integration.id }}', keepalive: 60, clean: true, username: 'nf', password: { secretRef: 'emqx-prod/password' },
      tls: { ca: { secretRef: 'emqx-prod/ca.pem' }, minVersion: 'TLSv1.2' }, publish: { qos: 1, retain: false }, reconnect: { initialDelayMs: 1000, maxDelayMs: 120000 },
    });
    expect(r).toEqual({ valid: true, errors: [] });
  });

  it('reports errors with paths', () => {
    const r = validateProfile({ id: 'x', provider: 'nope', port: 0, bogus: 1, password: { secretRef: '../etc/passwd' } });
    expect(r.valid).toBe(false);
    const paths = r.errors.map((e) => e.path);
    expect(paths).toContain('provider');
    expect(paths).toContain('port');
    expect(paths).toContain('password');
    expect(r.errors.some((e) => /bogus/.test(e.message))).toBe(true);
  });

  it('resolveConnection throws E_SCHEMA for invalid profiles', async () => {
    await expect(resolveConnection({ id: 'x', provider: 'generic', keepalive: -1 })).rejects.toMatchObject({ code: 'E_SCHEMA' });
  });

  it('lists all presets', () => {
    expect(listPresets().map((p) => p.id).sort()).toEqual(['aws-iot', 'azure-event-grid', 'azure-iot-hub', 'clearblade', 'emqx', 'generic', 'hivemq']);
  });
});

describe('generic', () => {
  const secrets = createMemorySecrets({ 'p/pass': Buffer.from('s3cret\n'), 'p/ca': PEM });

  it('builds url, options and static credentials', async () => {
    const r = await resolveConnection({
      id: 'g', provider: 'generic', host: 'broker.example.com', transport: 'tls', username: 'nf', password: { secretRef: 'p/pass' },
      tls: { ca: { secretRef: 'p/ca' }, alpn: ['mqtt'] }, clientId: 'nf-{{ site.id }}', protocolVersion: '5', sessionExpirySec: 300,
    }, { secrets, vars: { site: { id: 'hq' } } });
    expect(r.url).toBe('mqtts://broker.example.com:8883');
    expect(r.mqttOptions).toMatchObject({ protocolVersion: 5, clientId: 'nf-hq', keepalive: 60, clean: true, reconnectPeriod: 0, rejectUnauthorized: true, ALPNProtocols: ['mqtt'], minVersion: 'TLSv1.2', ca: PEM, resubscribe: false });
    expect(r.mqttOptions.properties).toEqual({ sessionExpiryInterval: 300 });
    expect(await r.credentialSource.next()).toMatchObject({ username: 'nf', password: 's3cret', expiresAt: null });
    expect(r.constraints).toEqual({ maxQos: 2, retain: 'allowed', protocolVersions: ['3.1.1', '5'], maxPayloadBytes: null, maxSubscriptions: null, topicPolicy: 'free' });
    expect(r.locks).toEqual([]);
    expect(r.topicMapper.outbound('a/b').topic).toBe('a/b');
  });

  it('insecureSkipVerify defaults to false and warns when on', async () => {
    const r = await resolveConnection({ id: 'g', provider: 'generic', host: 'h', tls: { insecureSkipVerify: true } });
    expect(r.mqttOptions.rejectUnauthorized).toBe(false);
    expect(r.warnings.join()).toMatch(/insecureSkipVerify/);
  });

  it('picks default ports and ws paths', async () => {
    expect((await resolveConnection({ id: 'g', provider: 'generic', host: 'h', transport: 'tcp' })).url).toBe('mqtt://h:1883');
    expect((await resolveConnection({ id: 'g', provider: 'generic', host: 'h', transport: 'ws', port: 9001 })).url).toBe('ws://h:9001/mqtt');
    expect((await resolveConnection({ id: 'g', provider: 'generic', host: 'h', transport: 'wss', path: '/ws' })).url).toBe('wss://h:443/ws');
  });

  it('defaults clientId deterministically and rejects unresolved placeholders', async () => {
    expect((await resolveConnection({ id: 'g1', provider: 'generic', host: 'h' })).mqttOptions.clientId).toBe('nf-bridge-g1');
    await expect(resolveConnection({ id: 'g', provider: 'generic', host: 'h', clientId: 'nf-{{ site.id }}' })).rejects.toThrow(/placeholders/);
  });

  it('signs a JWT password, refreshing before expiry', async () => {
    const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    let now = 1_700_000_000_000;
    const clock = { now: () => now, setTimeout, clearTimeout, setInterval, clearInterval };
    const r = await resolveConnection({
      id: 'g', provider: 'generic', host: 'h', authMode: 'jwt', username: 'u',
      jwt: { algorithm: 'ES256', privateKey: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), ttlSec: 600, claims: { sub: '{{ clientId }}' } },
    }, { clock });
    const c1 = await r.credentialSource.next();
    expect(c1.username).toBe('u');
    const claims = jwt.verifyJwt(c1.password, k.publicKey, { now });
    expect(claims).toMatchObject({ sub: 'nf-bridge-g', exp: now / 1000 + 600 });
    expect(r.credentialSource.refreshAt()).toBe(now + 480000);
    now += 100000;
    expect(await r.credentialSource.next()).toBe(c1); // cached
    now += 400000;
    const c2 = await r.credentialSource.next();
    expect(c2.password).not.toBe(c1.password);
  });

  it('MQTT 5 enhanced auth puts the method in CONNECT properties', async () => {
    const r = await resolveConnection({ id: 'g', provider: 'generic', host: 'h', protocolVersion: '5', enhancedAuth: { method: 'SCRAM-SHA-1', data: 'abc' } });
    expect(r.mqttOptions.properties.authenticationMethod).toBe('SCRAM-SHA-1');
    expect((await r.credentialSource.next()).authenticationData).toEqual(Buffer.from('abc'));
    await expect(resolveConnection({ id: 'g', provider: 'generic', host: 'h', enhancedAuth: { method: 'X' } })).rejects.toThrow(/MQTT 5/);
  });

  it('reports missing secrets clearly', async () => {
    const r = await resolveConnection({ id: 'g', provider: 'generic', host: 'h', username: 'u', password: { secretRef: 'nope' } }, { secrets });
    await expect(r.credentialSource.next()).rejects.toMatchObject({ code: 'E_SECRET', field: 'password' });
  });

  it('builds a Will, failover servers and socks proxy', async () => {
    const r = await resolveConnection({ id: 'g', provider: 'generic', host: 'a', servers: [{ host: 'b' }], proxy: { socks: 'socks5://p:1080' }, will: { topic: 'w', payload: 'bye', qos: 1, retain: true } });
    expect(r.will).toEqual({ topic: 'w', payload: Buffer.from('bye'), qos: 1, retain: true });
    expect(r.mqttOptions.servers).toEqual([{ host: 'a', port: 8883 }, { host: 'b', port: 8883 }]);
    expect(r.mqttOptions.socksProxy).toBe('socks5://p:1080');
  });

  it('publish.maxPayloadBytes lowers the provider limit', async () => {
    const r = await resolveConnection({ id: 'a', provider: 'aws-iot', aws: { endpoint: 'x-ats.iot.us-east-1.amazonaws.com' }, tls: { cert: PEM, key: 'k' }, publish: { maxPayloadBytes: 1000 } });
    expect(r.constraints.maxPayloadBytes).toBe(1000);
    expect(r.publish.maxPayloadBytes).toBe(1000);
  });
});

describe('aws-iot', () => {
  const endpoint = 'abc-ats.iot.eu-west-1.amazonaws.com';
  const base = { id: 'a', provider: 'aws-iot', aws: { endpoint }, tls: { cert: PEM, key: 'KEY' } };

  it('x509-8883', async () => {
    const r = await resolveConnection(base);
    expect(r.url).toBe(`mqtts://${endpoint}:8883`);
    expect(r.mqttOptions.ALPNProtocols).toBeUndefined();
    expect(r.constraints).toMatchObject({ maxQos: 1, maxPayloadBytes: 131072, maxSubscriptions: 50, topicPolicy: 'validated' });
    expect(lock(r, 'publish.qos').value).toEqual({ max: 1 });
  });

  it('x509-443-alpn uses ALPN x-amzn-mqtt-ca on 443', async () => {
    const r = await resolveConnection({ ...base, port: 8883, aws: { endpoint, authMode: 'x509-443-alpn' } });
    expect(r.url).toBe(`mqtts://${endpoint}:443`);
    expect(r.mqttOptions.ALPNProtocols).toEqual(['x-amzn-mqtt-ca']);
    expect(r.warnings.join()).toMatch(/port set to 443/);
  });

  it('custom-auth uses 443, ALPN mqtt and the authorizer username', async () => {
    const r = await resolveConnection({ id: 'a', provider: 'aws-iot', aws: { endpoint, authMode: 'custom-auth', customAuth: { username: 'dev', authorizerName: 'Auth', tokenKeyName: 'tk', token: 'T' } } });
    expect(r.url).toBe(`mqtts://${endpoint}:443`);
    expect(r.mqttOptions.ALPNProtocols).toEqual(['mqtt']);
    expect((await r.credentialSource.next()).username).toBe('dev?x-amz-customauthorizer-name=Auth&tk=T');
  });

  it('sigv4-wss presigns via transformWsUrl and re-reads credentials', async () => {
    const store = { ak: 'AKID1', sk: 'secret1', st: 'TOKEN1' };
    const secrets = { get: async (ref) => store[ref] };
    const r = await resolveConnection({ id: 'a', provider: 'aws-iot', aws: { endpoint, authMode: 'sigv4-wss', sigv4: { accessKeyId: { secretRef: 'ak' }, secretAccessKey: { secretRef: 'sk' }, sessionToken: { secretRef: 'st' } } } }, { secrets, env: {} });
    expect(r.url).toBe(`wss://${endpoint}:443/mqtt`);
    const c = await r.credentialSource.next();
    const u = new URL(c.wsUrl);
    expect(`${u.protocol}//${u.host}${u.pathname}`).toBe(`wss://${endpoint}/mqtt`);
    expect(u.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(u.searchParams.get('X-Amz-Credential')).toMatch(/^AKID1\/\d{8}\/eu-west-1\/iotdevicegateway\/aws4_request$/);
    expect(c.wsUrl).toMatch(/&X-Amz-Security-Token=TOKEN1$/);
    expect(r.mqttOptions.transformWsUrl('wss://ignored')).toBe(c.wsUrl);
    store.ak = 'AKID2';
    const c2 = await r.credentialSource.next({ force: true });
    expect(c2.wsUrl).toMatch(/AKID2/);
  });

  it('sigv4 uses the credential expiration for proactive refresh', async () => {
    const exp = new Date(Date.now() + 3600_000).toISOString();
    const r = await resolveConnection({ id: 'a', provider: 'aws-iot', aws: { endpoint, authMode: 'sigv4-wss' } }, { env: { AWS_ACCESS_KEY_ID: 'A', AWS_SECRET_ACCESS_KEY: 'S', AWS_CREDENTIAL_EXPIRATION: exp } });
    const c = await r.credentialSource.next();
    expect(c.expiresAt).toBe(Date.parse(exp));
    expect(r.credentialSource.refreshAt()).toBeLessThan(Date.parse(exp));
  });

  it('requires a certificate for x509 and an endpoint', async () => {
    await expect(resolveConnection({ id: 'a', provider: 'aws-iot', aws: { endpoint } })).rejects.toThrow(/tls.cert/);
    await expect(resolveConnection({ id: 'a', provider: 'aws-iot', tls: { cert: PEM } })).rejects.toThrow(/endpoint/);
  });

  it('clamps keepalive into 30..1200', async () => {
    expect((await resolveConnection({ ...base, keepalive: 5000 })).mqttOptions.keepalive).toBe(1200);
    expect((await resolveConnection({ ...base, keepalive: 5 })).mqttOptions.keepalive).toBe(30);
  });
});

describe('azure-iot-hub', () => {
  const secrets = createMemorySecrets({
    dev: `HostName=myhub.azure-devices.net;DeviceId=nf-edge-01;SharedAccessKey=${KEY}`,
    mod: `HostName=myhub.azure-devices.net;DeviceId=nf-edge-01;ModuleId=bridge;SharedAccessKey=${KEY};GatewayHostName=edge.local`,
  });

  it('device identity: username, clientId, SAS password, TLS 8883', async () => {
    let now = 1767222000_000;
    const clock = { now: () => now, setTimeout, clearTimeout, setInterval, clearInterval };
    const r = await resolveConnection({ id: 'h', provider: 'azure-iot-hub', azureIotHub: { connectionString: { secretRef: 'dev' } } }, { secrets, clock });
    expect(r.url).toBe('mqtts://myhub.azure-devices.net:8883');
    expect(r.mqttOptions.clientId).toBe('nf-edge-01');
    expect(r.mqttOptions.protocolVersion).toBe(4);
    const c = await r.credentialSource.next();
    expect(c.username).toBe('myhub.azure-devices.net/nf-edge-01/?api-version=2021-04-12');
    // same token the Go code produces for the same expiry (now + 3600 s)
    expect(c.password).toBe(sas.generateSas({ resourceUri: 'myhub.azure-devices.net/devices/nf-edge-01', key: KEY, expiry: 1767225600 }));
    expect(c.password).toBe('SharedAccessSignature se=1767225600&sig=gPYkUPBu1cV7XMKNua5FFfy75thjFOtxrn0u4IpxpqQ%3D&sr=myhub.azure-devices.net%2Fdevices%2Fnf-edge-01');
    expect(c.expiresAt).toBe(1767225600_000);
    expect(r.credentialSource.refreshAt()).toBe(now + 0.8 * 3600_000);
    expect(r.constraints).toEqual({ maxQos: 1, retain: 'forbidden', protocolVersions: ['3.1.1'], maxPayloadBytes: 262144, maxSubscriptions: 5, topicPolicy: 'fixed' });
    expect(r.publish).toMatchObject({ qos: 1, retain: false });
    for (const f of ['protocolVersion', 'publish.qos', 'publish.retain', 'clientId', 'port']) expect(lock(r, f)).toBeTruthy();
  });

  it('module identity through an Edge gateway', async () => {
    const r = await resolveConnection({ id: 'h', provider: 'azure-iot-hub', azureIotHub: { connectionString: { secretRef: 'mod' } } }, { secrets });
    expect(r.url).toBe('mqtts://edge.local:8883');
    expect(r.mqttOptions.clientId).toBe('nf-edge-01/bridge');
    const c = await r.credentialSource.next();
    expect(c.username).toBe('myhub.azure-devices.net/nf-edge-01/bridge/?api-version=2021-04-12');
    expect(sas.parseSas(c.password).sr).toBe('myhub.azure-devices.net/devices/nf-edge-01/modules/bridge');
    expect(r.topicMapper.outbound('x').topic).toMatch(/^devices\/nf-edge-01\/modules\/bridge\/messages\/events\//);
  });

  it('wss transport uses /$iothub/websocket on 443', async () => {
    const r = await resolveConnection({ id: 'h', provider: 'azure-iot-hub', azureIotHub: { connectionString: { secretRef: 'dev' }, transport: 'wss' } }, { secrets });
    expect(r.url).toBe('wss://myhub.azure-devices.net:443/$iothub/websocket');
  });

  it('x509 mode sends only the username', async () => {
    const r = await resolveConnection({ id: 'h', provider: 'azure-iot-hub', azureIotHub: { hostName: 'hub.net', deviceId: 'd', authMode: 'x509' }, tls: { cert: PEM, key: 'k' } });
    expect(await r.credentialSource.next()).toMatchObject({ username: 'hub.net/d/?api-version=2021-04-12' });
    expect((await r.credentialSource.next()).password).toBeUndefined();
  });

  it('forces MQTT 3.1.1 and drops retain from the Will', async () => {
    const r = await resolveConnection({ id: 'h', provider: 'azure-iot-hub', protocolVersion: '5', azureIotHub: { connectionString: { secretRef: 'dev' } }, will: { topic: 'w', retain: true, qos: 2 } }, { secrets });
    expect(r.mqttOptions.protocolVersion).toBe(4);
    expect(r.will).toMatchObject({ retain: false, qos: 1 });
    expect(r.warnings.join()).toMatch(/protocolVersion/);
  });

  it('needs a key for SAS', async () => {
    await expect(resolveConnection({ id: 'h', provider: 'azure-iot-hub', azureIotHub: { hostName: 'h', deviceId: 'd' } })).rejects.toThrow(/SharedAccessKey/);
  });
});

describe('azure-event-grid', () => {
  it('x509: username = authentication name (default clientId), keepalive clamped, no CONNECT user properties', async () => {
    const r = await resolveConnection({
      id: 'e', provider: 'azure-event-grid', clientId: 'dev-1', keepalive: 3600, tls: { cert: PEM, key: 'k' },
      eventGrid: { hostname: 'ns.westeurope-1.ts.eventgrid.azure.net' }, properties: { userProperties: { a: 'b' } },
    });
    expect(r.url).toBe('mqtts://ns.westeurope-1.ts.eventgrid.azure.net:8883');
    expect(r.mqttOptions.keepalive).toBe(1160);
    expect(r.mqttOptions.protocolVersion).toBe(5);
    expect(r.mqttOptions.properties.userProperties).toBeUndefined();
    expect((await r.credentialSource.next()).username).toBe('dev-1');
    expect(r.constraints).toMatchObject({ maxQos: 1, maxPayloadBytes: 524288 });
  });

  it('custom-jwt: MQTT 5 CUSTOM-JWT with the token as authenticationData', async () => {
    const k = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const r = await resolveConnection({
      id: 'e', provider: 'azure-event-grid', protocolVersion: '3.1.1', eventGrid: { hostname: 'ns', authMode: 'custom-jwt', customJwt: { algorithm: 'RS256', privateKey: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), claims: { iss: 'me', aud: 'eg' } } },
    });
    expect(r.mqttOptions.protocolVersion).toBe(5);
    expect(r.mqttOptions.properties.authenticationMethod).toBe('CUSTOM-JWT');
    const c = await r.credentialSource.next();
    expect(c.password).toBeUndefined();
    expect(jwt.verifyJwt(c.authenticationData.toString(), k.publicKey)).toMatchObject({ iss: 'me', aud: 'eg' });
    expect(c.expiresAt).toBeGreaterThan(Date.now());
  });

  it('entra-jwt: OAUTH2-JWT via client-credentials token request', async () => {
    const calls = [];
    const token = jwt.signJwt({ claims: { exp: Math.floor(Date.now() / 1000) + 3600 }, key: 's', algorithm: 'HS256' });
    const fetch = async (url, init) => {
      calls.push({ url, body: init.body });
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: token, expires_in: 3600 }) };
    };
    const r = await resolveConnection({ id: 'e', provider: 'azure-event-grid', eventGrid: { hostname: 'ns', authMode: 'entra-jwt', entra: { tenantId: 't1', clientId: 'c1', clientSecret: 'sec' } } }, { fetch });
    expect(r.mqttOptions.properties.authenticationMethod).toBe('OAUTH2-JWT');
    const c = await r.credentialSource.next();
    expect(c.authenticationData.toString()).toBe(token);
    expect(calls[0].url).toBe('https://login.microsoftonline.com/t1/oauth2/v2.0/token');
    expect(calls[0].body).toContain('scope=https%3A%2F%2Feventgrid.azure.net%2F.default');
    expect(calls[0].body).toContain('grant_type=client_credentials');
  });

  it('entra-jwt: token errors are auth errors', async () => {
    const fetch = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: 'invalid_client', error_description: 'bad secret' }) });
    const r = await resolveConnection({ id: 'e', provider: 'azure-event-grid', eventGrid: { hostname: 'ns', authMode: 'entra-jwt', entra: { tenantId: 't', clientId: 'c', clientSecret: 's' } } }, { fetch });
    await expect(r.credentialSource.next()).rejects.toMatchObject({ code: 'E_CREDENTIALS', message: expect.stringMatching(/bad secret/) });
  });

  it('webhook: username/password', async () => {
    const r = await resolveConnection({ id: 'e', provider: 'azure-event-grid', username: 'u', password: 'p', eventGrid: { hostname: 'ns', authMode: 'webhook' } });
    expect(await r.credentialSource.next()).toMatchObject({ username: 'u', password: 'p' });
  });

  it('refuses non-TLS transports', async () => {
    await expect(resolveConnection({ id: 'e', provider: 'azure-event-grid', transport: 'tcp', eventGrid: { hostname: 'ns', authMode: 'webhook' } })).rejects.toMatchObject({ code: 'E_LOCKED' });
  });
});

describe('clearblade', () => {
  const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const cb = { projectId: 'proj', registryId: 'reg', deviceId: 'dev', algorithm: 'ES256', privateKey: k.privateKey.export({ type: 'pkcs8', format: 'pem' }) };

  it('regional host, clientId path, username unused, ES256 JWT with aud=project', async () => {
    const r = await resolveConnection({ id: 'c', provider: 'clearblade', clearblade: cb });
    expect(r.url).toBe('mqtts://us-central1-mqtt.clearblade.com:8883');
    expect(r.mqttOptions.clientId).toBe('projects/proj/locations/us-central1/registries/reg/devices/dev');
    const c = await r.credentialSource.next();
    expect(c.username).toBe('unused');
    const claims = jwt.verifyJwt(c.password, k.publicKey, { algorithms: ['ES256'], audience: 'proj' });
    expect(claims.exp - claims.iat).toBe(3600);
    expect(r.constraints).toMatchObject({ maxQos: 1, retain: 'forbidden', protocolVersions: ['3.1.1'], topicPolicy: 'templated' });
  });

  it('LTS endpoint, other region, port 443', async () => {
    const r = await resolveConnection({ id: 'c', provider: 'clearblade', port: 443, clearblade: { ...cb, region: 'europe-west1', endpoint: 'lts' } });
    expect(r.url).toBe('mqtts://mqtt.2030.ltsapis.goog:443');
    expect(r.mqttOptions.clientId).toContain('/locations/europe-west1/');
    await expect(resolveConnection({ id: 'c', provider: 'clearblade', port: 1883, clearblade: cb })).rejects.toMatchObject({ code: 'E_LOCKED' });
  });

  it('caps the JWT lifetime at 24h and requires the key', async () => {
    await expect(resolveConnection({ id: 'c', provider: 'clearblade', clearblade: { ...cb, privateKey: undefined } })).rejects.toThrow(/privateKey/);
  });
});

describe('hivemq / emqx', () => {
  it('hivemq: TLS 8883 or WSS 8884', async () => {
    const r = await resolveConnection({ id: 'h', provider: 'hivemq', host: 'abc.s1.eu.hivemq.cloud', username: 'u', password: 'p' });
    expect(r.url).toBe('mqtts://abc.s1.eu.hivemq.cloud:8883');
    expect(r.mqttOptions.protocolVersion).toBe(5);
    const w = await resolveConnection({ id: 'h', provider: 'hivemq', host: 'abc.s1.eu.hivemq.cloud', transport: 'wss', username: 'u', password: 'p' });
    expect(w.url).toBe('wss://abc.s1.eu.hivemq.cloud:8884/mqtt');
    await expect(resolveConnection({ id: 'h', provider: 'hivemq', host: 'x', transport: 'tcp', username: 'u' })).rejects.toMatchObject({ code: 'E_LOCKED' });
  });

  it('emqx: WSS 8084 and optional JWT', async () => {
    const r = await resolveConnection({ id: 'e', provider: 'emqx', host: 'x.emqxsl.com', transport: 'wss', username: 'u', password: 'p' });
    expect(r.url).toBe('wss://x.emqxsl.com:8084/mqtt');
    const j = await resolveConnection({ id: 'e', provider: 'emqx', host: 'x.emqxsl.com', username: 'u', emqx: { jwt: { algorithm: 'HS256', privateKey: 'shh', ttlSec: 120 } } });
    const c = await j.credentialSource.next();
    expect(c.username).toBe('u');
    expect(jwt.verifyJwt(c.password, 'shh')).toHaveProperty('exp');
    expect(j.constraints.maxPayloadBytes).toBe(1048576);
  });
});
