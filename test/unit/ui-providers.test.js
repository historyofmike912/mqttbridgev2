import { describe, it, expect } from 'vitest';
import { providerLocks, mergeLocks, checkConstraints, schemaLocks, PROVIDERS, PROVIDER_DEFAULTS } from '../../static/js/lib/providers.mjs';

const lockMap = (p) => Object.fromEntries(providerLocks(p).map((l) => [l.field, l]));

describe('ui provider locks', () => {
  it('has defaults for every provider', () => {
    for (const p of PROVIDERS) expect(PROVIDER_DEFAULTS[p.id]).toBeTruthy();
  });
  it('generic has no locks', () => {
    expect(providerLocks({ provider: 'generic' })).toEqual([]);
  });
  it('azure iot hub derives host, client id and username and forbids retain', () => {
    const l = lockMap({ provider: 'azure-iot-hub', transport: 'tls', azureIotHub: { hostName: 'h.azure-devices.net', deviceId: 'd1' } });
    expect(l.protocolVersion.value).toBe('3.1.1');
    expect(l.host.value).toBe('h.azure-devices.net');
    expect(l.clientId.value).toBe('d1');
    expect(l.username.value).toBe('h.azure-devices.net/d1/?api-version=2021-04-12');
    expect(l['publish.retain'].value).toBe(false);
    expect(l.port.value).toBe(8883);
    const w = lockMap({ provider: 'azure-iot-hub', transport: 'wss', publish: { qos: 2 } });
    expect(w.path.value).toBe('/$iothub/websocket');
    expect(w.port.value).toBe(443);
    expect(w['publish.qos'].value).toBe(1);
  });
  it('aws ALPN mode locks port 443 and ALPN', () => {
    const l = lockMap({ provider: 'aws-iot', aws: { authMode: 'x509-alpn-443' } });
    expect(l.port.value).toBe(443);
    expect(l['tls.alpn'].value).toEqual(['x-amzn-mqtt-ca']);
    expect(lockMap({ provider: 'aws-iot', aws: { authMode: 'sigv4-wss' } }).transport.value).toBe('wss');
  });
  it('clearblade derives the client id', () => {
    const l = lockMap({ provider: 'clearblade', clearblade: { projectId: 'p', registryId: 'r', deviceId: 'd' } });
    expect(l.clientId.value).toBe('projects/p/locations/us-central1/registries/r/devices/d');
    expect(l.password.value).toBeUndefined();
  });
  it('merges lock lists with later winning and reads x-locks', () => {
    const m = mergeLocks([{ field: 'a', value: 1 }], [{ field: 'a', value: 2 }, { field: 'b', value: 3 }]);
    expect(m).toEqual([{ field: 'a', value: 2 }, { field: 'b', value: 3 }]);
    expect(schemaLocks({ 'x-locks': { emqx: [{ field: 'port', value: 8883 }] } }, 'emqx')).toHaveLength(1);
    expect(schemaLocks({}, 'emqx')).toEqual([]);
  });
});

describe('ui connection constraints', () => {
  it('reports protocol version, qos, retain and provider violations', () => {
    const c = { protocolVersions: ['3.1.1'], minQos: 1, retain: 'forbidden', providers: ['generic'] };
    expect(checkConstraints({ provider: 'emqx', protocolVersion: '5', publish: { qos: 0, retain: true } }, c)).toHaveLength(4);
    expect(checkConstraints({ provider: 'generic', protocolVersion: '3.1.1', publish: { qos: 1 } }, c)).toEqual([]);
    expect(checkConstraints({}, undefined)).toEqual([]);
  });
});
