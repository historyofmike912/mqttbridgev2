import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import sas from '../../lib/connection/credentials/sas.js';
import jwt from '../../lib/connection/credentials/jwt.js';
import sigv4 from '../../lib/connection/credentials/sigv4.js';
import awsPreset from '../../lib/connection/presets/aws-iot.js';

describe('SAS (matches NF Go GenerateSharedAccessSignature)', () => {
  // Vectors produced by running gobac src/sparkplug/azure.go GenerateSharedAccessSignature
  // (go 1.23) with time.Now()+TTL replaced by the fixed expiry below.
  const KEY = 'c2VjcmV0LWtleS1mb3ItdGVzdGluZy0xMjM0NTY3ODkw';
  const vectors = [
    {
      uri: 'myhub.azure-devices.net/devices/nf-edge-01',
      key: KEY,
      se: 1767225600,
      out: 'SharedAccessSignature se=1767225600&sig=gPYkUPBu1cV7XMKNua5FFfy75thjFOtxrn0u4IpxpqQ%3D&sr=myhub.azure-devices.net%2Fdevices%2Fnf-edge-01',
    },
    {
      uri: 'myhub.azure-devices.net/devices/nf-edge-01/modules/bridge',
      key: KEY,
      se: 1767225600,
      out: 'SharedAccessSignature se=1767225600&sig=l%2FM0MOEq3ZAg0VNJ12%2BAU%2Flr7qL0TjYF0nf22eaHd%2F0%3D&sr=myhub.azure-devices.net%2Fdevices%2Fnf-edge-01%2Fmodules%2Fbridge',
    },
    {
      // exercises Go QueryEscape corner cases: space -> '+', and !()*' escaped
      uri: "hub with space!.net/devices/dev(1)*'",
      key: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
      se: 2000000000,
      out: 'SharedAccessSignature se=2000000000&sig=rNLaELkZ3BT1fd44GDdC3zx2rPnSNYlesPI2TWPO9QE%3D&sr=hub+with+space%21.net%2Fdevices%2Fdev%281%29%2A%27',
    },
  ];

  for (const v of vectors) {
    it(`reproduces Go output for ${v.uri}`, () => {
      expect(sas.generateSas({ resourceUri: v.uri, key: v.key, expiry: v.se })).toBe(v.out);
    });
  }

  it('signature is HMAC-SHA256(key, urlencode(sr)\\nse), independently computed', () => {
    const uri = 'myhub.azure-devices.net/devices/nf-edge-01';
    const expected = crypto.createHmac('sha256', Buffer.from(KEY, 'base64')).update(`${encodeURIComponent(uri)}\n1767225600`).digest('base64');
    expect(sas.parseSas(sas.generateSas({ resourceUri: uri, key: KEY, expiry: 1767225600 })).sig).toBe(expected);
  });

  it('builds device and module resource URIs like the Go code', () => {
    expect(sas.sasResourceUri('h.net', 'd')).toBe('h.net/devices/d');
    expect(sas.sasResourceUri('h.net', 'd', 'm')).toBe('h.net/devices/d/modules/m');
  });

  it('adds skn for policy tokens (sorted like url.Values)', () => {
    const t = sas.generateSas({ resourceUri: 'h.net/devices/d', key: KEY, expiry: 10, keyName: 'device' });
    expect(t).toMatch(/^SharedAccessSignature se=10&sig=[^&]+&skn=device&sr=h.net%2Fdevices%2Fd$/);
  });

  it('parses and verifies tokens, detecting tampering and expiry', () => {
    const uri = 'h.net/devices/d';
    const t = sas.generateSas({ resourceUri: uri, key: KEY, expiry: 2000 });
    expect(sas.verifySas(t, KEY, { now: 1000 * 1000 })).toEqual({ ok: true, expiresAt: 2000 * 1000 });
    expect(sas.verifySas(t, KEY, { now: 2001 * 1000 }).reason).toBe('expired');
    expect(sas.verifySas(t.replace('se=2000', 'se=3000'), KEY, { now: 0 }).reason).toBe('bad signature');
    expect(sas.verifySas(t, 'AAAA', { now: 0 }).reason).toBe('bad signature');
    expect(sas.verifySas(t, KEY, { now: 0, resourceUri: 'h.net/devices/other' }).reason).toBe('resource mismatch');
    expect(sas.verifySas('garbage', KEY).reason).toBe('malformed');
  });

  it('rejects invalid keys', () => {
    expect(() => sas.generateSas({ resourceUri: 'x', key: 'not base64!', expiry: 1 })).toThrow(/base64/);
  });

  it('parses connection strings, keeping base64 padding', () => {
    const cs = sas.parseConnectionString(`HostName=myhub.azure-devices.net;DeviceId=dev1;ModuleId=mod;SharedAccessKey=${KEY.slice(0, -2)}==;GatewayHostName=edge.local`);
    expect(cs).toMatchObject({ hostName: 'myhub.azure-devices.net', deviceId: 'dev1', moduleId: 'mod', sharedAccessKey: `${KEY.slice(0, -2)}==`, gatewayHostName: 'edge.local', x509: false });
    expect(sas.parseConnectionString('HostName=h;DeviceId=d;x509=true').x509).toBe(true);
    expect(() => sas.parseConnectionString('DeviceId=d')).toThrow(/HostName/);
    expect(() => sas.parseConnectionString('HostName=h')).toThrow(/DeviceId/);
  });

  it('goQueryEscape matches Go url.QueryEscape', () => {
    expect(sas.goQueryEscape("a b/c?d=e&f+g!'()*~._-")).toBe('a+b%2Fc%3Fd%3De%26f%2Bg%21%27%28%29%2A~._-');
  });
});

describe('JWT', () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ecPriv = ec.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const ecPub = ec.publicKey.export({ type: 'spki', format: 'pem' });
  const rsaPriv = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const rsaPub = rsa.publicKey.export({ type: 'spki', format: 'pem' });
  const now = 1_700_000_000_000;
  const claims = { aud: 'my-project', iat: now / 1000, exp: now / 1000 + 3600 };

  it('ES256 produces a 64-byte JOSE (r||s) signature verifiable with node crypto', () => {
    const t = jwt.signJwt({ claims, key: ecPriv, algorithm: 'ES256' });
    const [h, p, s] = t.split('.');
    const sig = Buffer.from(s, 'base64url');
    expect(sig.length).toBe(64);
    expect(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, sig)).toBe(true);
    // and it is NOT a DER signature
    expect(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: 'der' }, sig)).toBe(false);
    expect(JSON.parse(Buffer.from(h, 'base64url'))).toEqual({ alg: 'ES256', typ: 'JWT' });
    expect(jwt.verifyJwt(t, ecPub, { now })).toEqual(claims);
  });

  it('RS256 tokens verify with the public key', () => {
    const t = jwt.signJwt({ claims, key: rsaPriv, algorithm: 'RS256', header: { kid: 'k1' } });
    const [h, p, s] = t.split('.');
    expect(crypto.verify('sha256', Buffer.from(`${h}.${p}`), rsa.publicKey, Buffer.from(s, 'base64url'))).toBe(true);
    expect(jwt.decodeJwt(t).header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'k1' });
    expect(jwt.verifyJwt(t, rsaPub, { now, audience: 'my-project', algorithms: ['RS256'] }).aud).toBe('my-project');
  });

  it('rejects bad signatures, wrong keys, expiry, nbf, audience and disallowed algorithms', () => {
    const t = jwt.signJwt({ claims, key: rsaPriv, algorithm: 'RS256' });
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
    expect(() => jwt.verifyJwt(t, other, { now })).toThrow(/signature/);
    expect(() => jwt.verifyJwt(t, rsaPub, { now: now + 3600 * 1000 })).toThrow(/expired/);
    expect(() => jwt.verifyJwt(t, rsaPub, { now, audience: 'x' })).toThrow(/audience/);
    expect(() => jwt.verifyJwt(t, rsaPub, { now, algorithms: ['ES256'] })).toThrow(/not allowed/);
    const nbf = jwt.signJwt({ claims: { nbf: now / 1000 + 60 }, key: rsaPriv });
    expect(() => jwt.verifyJwt(nbf, rsaPub, { now })).toThrow(/not yet/);
    const parts = t.split('.');
    const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ ...claims, aud: 'evil' })).toString('base64url')}.${parts[2]}`;
    expect(() => jwt.verifyJwt(tampered, rsaPub, { now })).toThrow(/signature/);
  });

  it('refuses mismatched key types', () => {
    expect(() => jwt.signJwt({ claims, key: rsaPriv, algorithm: 'ES256' })).toThrow(/EC key/);
    expect(() => jwt.signJwt({ claims, key: ecPriv, algorithm: 'RS256' })).toThrow(/RSA key/);
  });

  it('HS256 round-trips and jwtExpiresAt reads exp', () => {
    const t = jwt.signJwt({ claims, key: 'shared-secret', algorithm: 'HS256' });
    expect(jwt.verifyJwt(t, 'shared-secret', { now })).toEqual(claims);
    expect(() => jwt.verifyJwt(t, 'other', { now })).toThrow();
    expect(jwt.jwtExpiresAt(t)).toBe(claims.exp * 1000);
    expect(jwt.jwtExpiresAt('nope')).toBeNull();
  });

  it('ES384 signatures are 96 bytes', () => {
    const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const t = jwt.signJwt({ claims, key: k.privateKey, algorithm: 'ES384' });
    expect(Buffer.from(t.split('.')[2], 'base64url').length).toBe(96);
    expect(jwt.verifyJwt(t, k.publicKey, { now })).toEqual(claims);
  });
});

describe('SigV4 presigned URL', () => {
  const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
  const host = 'abc123-ats.iot.us-east-1.amazonaws.com';
  const now = Date.UTC(2026, 0, 2, 3, 4, 5);

  function independentSignature(u) {
    // Plain-crypto SigV4 (no aws4) to cross-check the library output.
    const q = new URL(u).searchParams;
    const date = '20260102';
    const amzDate = '20260102T030405Z';
    const scope = `${date}/us-east-1/iotdevicegateway/aws4_request`;
    const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const params = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${creds.accessKeyId}/${scope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': q.get('X-Amz-Expires'),
      'X-Amz-SignedHeaders': 'host',
    };
    const cq = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&');
    const creq = ['GET', '/mqtt', cq, `host:${host}\n`, 'host', crypto.createHash('sha256').update('').digest('hex')].join('\n');
    const sts = ['AWS4-HMAC-SHA256', amzDate, scope, crypto.createHash('sha256').update(creq).digest('hex')].join('\n');
    const h = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
    const kSig = h(h(h(h(`AWS4${creds.secretAccessKey}`, date), 'us-east-1'), 'iotdevicegateway'), 'aws4_request');
    return crypto.createHmac('sha256', kSig).update(sts).digest('hex');
  }

  it('signs a wss://…/mqtt URL that matches an independent SigV4 implementation', () => {
    const u = sigv4.presignIotWssUrl({ host, credentials: creds, now, expiresSec: 3600 });
    const url = new URL(u);
    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe(host);
    expect(url.pathname).toBe('/mqtt');
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(url.searchParams.get('X-Amz-Credential')).toBe('AKIDEXAMPLE/20260102/us-east-1/iotdevicegateway/aws4_request');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Amz-Signature')).toBe(independentSignature(u));
    expect(url.searchParams.has('X-Amz-Security-Token')).toBe(false);
  });

  it('appends the session token after signing (signature unchanged)', () => {
    const plain = sigv4.presignIotWssUrl({ host, credentials: creds, now, expiresSec: 3600 });
    const withTok = sigv4.presignIotWssUrl({ host, credentials: { ...creds, sessionToken: 'tok/en+=' }, now, expiresSec: 3600 });
    expect(withTok.startsWith(plain + '&X-Amz-Security-Token=')).toBe(true);
    expect(withTok.endsWith('X-Amz-Security-Token=tok%2Fen%2B%3D')).toBe(true);
    expect(new URL(withTok).searchParams.get('X-Amz-Signature')).toBe(independentSignature(plain));
  });

  it('infers the region from the endpoint and requires keys', () => {
    expect(sigv4.regionFromEndpoint('x-ats.iot.eu-west-1.amazonaws.com')).toBe('eu-west-1');
    expect(sigv4.regionFromEndpoint('broker.example.com')).toBeUndefined();
    expect(() => sigv4.presignIotWssUrl({ host: 'broker.example.com', credentials: creds })).toThrow(/region/);
    expect(() => sigv4.presignIotWssUrl({ host, credentials: {} })).toThrow(/accessKeyId/);
  });
});

describe('AWS custom authorizer username', () => {
  it('formats the query string AWS expects', () => {
    expect(awsPreset.customAuthUsername({ username: 'dev', authorizerName: 'MyAuth', tokenKeyName: 'tok', token: 'a b', signature: 's+/=' }))
      .toBe('dev?x-amz-customauthorizer-name=MyAuth&x-amz-customauthorizer-signature=s%2B%2F%3D&tok=a%20b');
    expect(awsPreset.customAuthUsername({ username: 'dev' })).toBe('dev');
  });

  it('signs the token with RSA-SHA256', () => {
    const k = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sig = awsPreset.signAuthorizerToken('token-value', k.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    expect(crypto.verify('sha256', Buffer.from('token-value'), k.publicKey, Buffer.from(sig, 'base64'))).toBe(true);
  });
});
