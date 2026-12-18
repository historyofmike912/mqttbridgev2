/**
 * ClearBlade IoT Core contract fake on aedes: verifies the JWT password with the
 * device public key (RS256 and ES256), the clientId path and username 'unused',
 * and the /devices/{id}/… topic templates.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import crypto from 'node:crypto';
import conn from '../../lib/connection/index.js';
import jwt from '../../lib/connection/credentials/jwt.js';
import { startBroker, ensureCerts, hasOpenssl, waitFor, quietLog } from './connection-helpers.js';

const { resolveConnection, MqttConnection, withEndpoint } = conn;
const d = hasOpenssl() ? describe : describe.skip;

let certs;
const cleanup = [];
beforeAll(() => {
  if (hasOpenssl()) certs = ensureCerts();
});
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

function clearbladeFake({ projectId, region, registryId, devices }) {
  const log = { auth: [], rejected: [], published: [] };
  const re = new RegExp(`^projects/${projectId}/locations/${region}/registries/${registryId}/devices/([^/]+)$`);
  return {
    log,
    authenticate(client, username, password, cb) {
      const fail = (why) => {
        log.rejected.push(why);
        cb(Object.assign(new Error(why), { returnCode: 5 }), false);
      };
      const m = re.exec(client.id);
      if (!m || !devices[m[1]]) return fail(`bad client id ${client.id}`);
      if (username !== 'unused') return fail('username must be "unused"');
      try {
        const claims = jwt.verifyJwt(password.toString(), devices[m[1]].publicKey, { algorithms: ['RS256', 'ES256'], audience: projectId });
        if (!claims.iat || claims.exp - claims.iat > 86400) return fail('bad lifetime');
        log.auth.push({ device: m[1], alg: jwt.decodeJwt(password.toString()).header.alg, claims });
        client.deviceId = m[1];
        cb(null, true);
      } catch (e) {
        fail(`jwt: ${e.message}`);
      }
    },
    authorizePublish(client, packet, cb) {
      if (!/^\/devices\/[^/]+\/(events(\/.+)?|state)$/.test(packet.topic)) return cb(new Error('topic'));
      log.published.push(packet.topic);
      cb(null);
    },
    authorizeSubscribe(client, sub, cb) {
      const ok = sub.topic === `/devices/${client.deviceId}/config` || sub.topic === `/devices/${client.deviceId}/commands/#`;
      cb(null, ok ? sub : null);
    },
  };
}

d('ClearBlade IoT Core contract', () => {
  for (const alg of ['RS256', 'ES256']) {
    it(`authenticates with an ${alg} JWT and uses the device topics`, async () => {
      const keys = alg === 'ES256' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const fake = clearbladeFake({ projectId: 'proj', region: 'us-central1', registryId: 'reg', devices: { 'ahu-1': { publicKey: keys.publicKey } } });
      const b = await startBroker({ certs, transport: 'tls', ...fake });
      cleanup.push(() => b.close());
      const r = await resolveConnection({
        id: 'cb', provider: 'clearblade', host: 'localhost', tls: { ca: certs.ca.cert },
        clearblade: { projectId: 'proj', registryId: 'reg', deviceId: 'ahu-1', algorithm: alg, privateKey: { secretRef: 'cb/key.pem' } },
      }, { log: quietLog, secrets: conn.createMemorySecrets({ 'cb/key.pem': keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) }) });
      const c = new MqttConnection(withEndpoint(r, { port: b.port }), { log: quietLog });
      cleanup.push(() => c.stop());
      await c.start();
      expect(c.status.state).toBe('connected');
      expect(fake.log.rejected).toEqual([]);
      expect(fake.log.auth[0]).toMatchObject({ device: 'ahu-1', alg, claims: { aud: 'proj' } });

      const cfg = new Promise((res) => c.once('message', (t, p) => res([t, p.toString()])));
      expect(await c.subscribe([{ filter: '/devices/ahu-1/config', qos: 1 }])).toEqual([{ filter: '/devices/ahu-1/config', qos: 1 }]);
      await new Promise((res) => b.aedes.publish({ cmd: 'publish', topic: '/devices/ahu-1/config', payload: Buffer.from('{"pointset":{}}'), qos: 1, retain: false, dup: false }, res));
      expect(await cfg).toEqual(['/devices/ahu-1/config', '{"pointset":{}}']);

      await c.publish('/devices/ahu-1/events/pointset', '{}', { qos: 1 });
      await c.publish('/devices/ahu-1/state', '{}', { qos: 1 });
      expect(fake.log.published).toEqual(['/devices/ahu-1/events/pointset', '/devices/ahu-1/state']);
      await expect(c.publish('udmi/x', '{}')).rejects.toMatchObject({ code: 'E_TOPIC_POLICY' });
    });
  }

  it('a key that does not match the registered device is refused (auth_failed)', async () => {
    const registered = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const fake = clearbladeFake({ projectId: 'proj', region: 'us-central1', registryId: 'reg', devices: { d: { publicKey: registered.publicKey } } });
    const b = await startBroker({ certs, transport: 'tls', ...fake });
    cleanup.push(() => b.close());
    const r = await resolveConnection({
      id: 'cb', provider: 'clearblade', host: 'localhost', tls: { ca: certs.ca.cert },
      clearblade: { projectId: 'proj', registryId: 'reg', deviceId: 'd', algorithm: 'ES256', privateKey: other.privateKey.export({ type: 'pkcs8', format: 'pem' }) },
    }, { log: quietLog });
    const c = new MqttConnection(withEndpoint(r, { port: b.port }), { log: quietLog });
    cleanup.push(() => c.stop());
    await c.start();
    await waitFor(() => c.status.state === 'auth_failed', { what: 'auth_failed' });
    expect(fake.log.rejected[0]).toMatch(/jwt: bad JWT signature/);
  });
});
