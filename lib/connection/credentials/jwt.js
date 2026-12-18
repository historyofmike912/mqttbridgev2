'use strict';
/**
 * Minimal JWS/JWT (compact serialisation) with Node crypto.
 * ES* signatures use the JOSE form (raw r||s, RFC 7518 §3.4), not DER.
 */
const crypto = require('node:crypto');

const ALGS = {
  RS256: { kind: 'rsa', hash: 'sha256' },
  RS384: { kind: 'rsa', hash: 'sha384' },
  RS512: { kind: 'rsa', hash: 'sha512' },
  PS256: { kind: 'pss', hash: 'sha256' },
  ES256: { kind: 'ec', hash: 'sha256', size: 32 },
  ES384: { kind: 'ec', hash: 'sha384', size: 48 },
  ES512: { kind: 'ec', hash: 'sha512', size: 66 },
  HS256: { kind: 'hmac', hash: 'sha256' },
  HS384: { kind: 'hmac', hash: 'sha384' },
  HS512: { kind: 'hmac', hash: 'sha512' },
};

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function err(msg, extra) {
  return Object.assign(new Error(msg), { code: 'E_JWT' }, extra);
}

/**
 * @param {string|Buffer|crypto.KeyObject} key
 * @param {'private'|'public'} type
 */
function toKey(key, type) {
  if (key instanceof crypto.KeyObject) return key;
  return type === 'private' ? crypto.createPrivateKey(key) : crypto.createPublicKey(key);
}

/**
 * Sign a JWT.
 * @param {object} o
 * @param {Record<string, any>} o.claims
 * @param {string|Buffer|crypto.KeyObject} o.key  PEM private key (or HMAC secret for HS*)
 * @param {keyof ALGS} [o.algorithm]  default RS256
 * @param {Record<string, any>} [o.header]  extra header fields (e.g. kid)
 * @param {string} [o.passphrase]
 * @returns {string}
 */
function signJwt({ claims, key, algorithm = 'RS256', header = {}, passphrase }) {
  const alg = ALGS[algorithm];
  if (!alg) throw err(`unsupported JWT algorithm ${algorithm}`);
  const h = { alg: algorithm, typ: 'JWT', ...header };
  const input = `${b64url(JSON.stringify(h))}.${b64url(JSON.stringify(claims))}`;
  let sig;
  if (alg.kind === 'hmac') {
    sig = crypto.createHmac(alg.hash, key instanceof crypto.KeyObject ? key : Buffer.from(key)).update(input).digest();
  } else {
    const k = passphrase && !(key instanceof crypto.KeyObject)
      ? crypto.createPrivateKey({ key, passphrase })
      : toKey(key, 'private');
    checkKeyType(k, alg, algorithm);
    /** @type {any} */
    const opts = { key: k };
    if (alg.kind === 'ec') opts.dsaEncoding = 'ieee-p1363';
    if (alg.kind === 'pss') {
      opts.padding = crypto.constants.RSA_PKCS1_PSS_PADDING;
      opts.saltLength = crypto.constants.RSA_PSS_SALTLEN_DIGEST;
    }
    sig = crypto.sign(alg.hash, Buffer.from(input), opts);
  }
  return `${input}.${b64url(sig)}`;
}

function checkKeyType(k, alg, name) {
  const t = k.asymmetricKeyType;
  if (alg.kind === 'ec' && t !== 'ec') throw err(`${name} needs an EC key, got ${t}`);
  if ((alg.kind === 'rsa' || alg.kind === 'pss') && t !== 'rsa' && t !== 'rsa-pss') throw err(`${name} needs an RSA key, got ${t}`);
}

/**
 * Decode without verifying.
 * @param {string} token
 * @returns {{header: any, payload: any, signature: Buffer, signingInput: string}}
 */
function decodeJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw err('malformed JWT');
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
      payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
      signature: Buffer.from(parts[2], 'base64url'),
      signingInput: `${parts[0]}.${parts[1]}`,
    };
  } catch (e) {
    throw err('malformed JWT');
  }
}

/**
 * Verify a JWT signature and the exp/nbf claims.
 * @param {string} token
 * @param {string|Buffer|crypto.KeyObject} key  public key PEM (or HMAC secret)
 * @param {{algorithms?: string[], now?: number, audience?: string, clockSkewSec?: number}} [opts]
 * @returns {Record<string, any>} the claims
 */
function verifyJwt(token, key, opts = {}) {
  const { header, payload, signature, signingInput } = decodeJwt(token);
  const alg = ALGS[header.alg];
  if (!alg) throw err(`unsupported JWT algorithm ${header.alg}`);
  if (opts.algorithms && !opts.algorithms.includes(header.alg)) throw err(`algorithm ${header.alg} not allowed`);
  let ok;
  if (alg.kind === 'hmac') {
    const expected = crypto.createHmac(alg.hash, Buffer.from(key)).update(signingInput).digest();
    ok = expected.length === signature.length && crypto.timingSafeEqual(expected, signature);
  } else {
    /** @type {any} */
    const o = { key: toKey(key, 'public') };
    if (alg.kind === 'ec') {
      o.dsaEncoding = 'ieee-p1363';
      if (signature.length !== alg.size * 2) throw err('bad ES signature length (DER signature?)');
    }
    if (alg.kind === 'pss') {
      o.padding = crypto.constants.RSA_PKCS1_PSS_PADDING;
      o.saltLength = crypto.constants.RSA_PSS_SALTLEN_DIGEST;
    }
    ok = crypto.verify(alg.hash, Buffer.from(signingInput), o, signature);
  }
  if (!ok) throw err('bad JWT signature', { reason: 'signature' });
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const skew = opts.clockSkewSec ?? 0;
  if (payload.exp != null && now >= payload.exp + skew) throw err('JWT expired', { reason: 'expired' });
  if (payload.nbf != null && now + skew < payload.nbf) throw err('JWT not yet valid', { reason: 'nbf' });
  if (opts.audience != null) {
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(opts.audience)) throw err('JWT audience mismatch', { reason: 'aud' });
  }
  return payload;
}

/**
 * Expiry of a JWT in ms, or null when it has no exp claim / is not a JWT.
 * @param {string} token
 */
function jwtExpiresAt(token) {
  try {
    const { payload } = decodeJwt(token);
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch (e) {
    return null;
  }
}

module.exports = { signJwt, verifyJwt, decodeJwt, jwtExpiresAt, ALGORITHMS: Object.keys(ALGS) };
