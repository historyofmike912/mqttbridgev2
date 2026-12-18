'use strict';
/** Human-readable reasons for CONNACK codes, SUBACK codes and TLS/socket errors. */

const CONNACK_V3 = {
  0: 'Connection accepted',
  1: 'Refused: unacceptable protocol version (the broker does not speak this MQTT version)',
  2: 'Refused: client identifier rejected (check the client ID format or uniqueness)',
  3: 'Refused: server unavailable',
  4: 'Refused: bad username or password',
  5: 'Refused: not authorized (credentials rejected or the client is not allowed to connect)',
};

const REASON_V5 = {
  0x00: 'Success',
  0x04: 'Disconnect with will message',
  0x10: 'No matching subscribers',
  0x11: 'No subscription existed',
  0x18: 'Continue authentication',
  0x19: 'Re-authenticate',
  0x80: 'Unspecified error',
  0x81: 'Malformed packet',
  0x82: 'Protocol error',
  0x83: 'Implementation-specific error',
  0x84: 'Unsupported protocol version',
  0x85: 'Client identifier not valid',
  0x86: 'Bad user name or password',
  0x87: 'Not authorized',
  0x88: 'Server unavailable',
  0x89: 'Server busy',
  0x8a: 'Banned',
  0x8b: 'Server shutting down',
  0x8c: 'Bad authentication method',
  0x8d: 'Keep alive timeout',
  0x8e: 'Session taken over (another client connected with the same client ID)',
  0x8f: 'Topic filter invalid',
  0x90: 'Topic name invalid',
  0x91: 'Packet identifier in use',
  0x92: 'Packet identifier not found',
  0x93: 'Receive maximum exceeded',
  0x94: 'Topic alias invalid',
  0x95: 'Packet too large',
  0x96: 'Message rate too high',
  0x97: 'Quota exceeded',
  0x98: 'Administrative action',
  0x99: 'Payload format invalid',
  0x9a: 'Retain not supported',
  0x9b: 'QoS not supported',
  0x9c: 'Use another server',
  0x9d: 'Server moved',
  0x9e: 'Shared subscriptions not supported',
  0x9f: 'Connection rate exceeded',
  0xa0: 'Maximum connect time',
  0xa1: 'Subscription identifiers not supported',
  0xa2: 'Wildcard subscriptions not supported',
};

const AUTH_CODES_V3 = new Set([4, 5]);
const AUTH_CODES_V5 = new Set([0x86, 0x87, 0x8a, 0x8c]);

/**
 * @param {number} code
 * @param {number} protocolVersion 3|4|5
 */
function connackReason(code, protocolVersion = 4) {
  if (protocolVersion === 5) return REASON_V5[code] ? `${REASON_V5[code]} (0x${code.toString(16)})` : `Unknown reason code 0x${Number(code).toString(16)}`;
  return CONNACK_V3[code] || `Unknown return code ${code}`;
}

function isAuthCode(code, protocolVersion = 4) {
  return protocolVersion === 5 ? AUTH_CODES_V5.has(code) : AUTH_CODES_V3.has(code);
}

/** SUBACK granted QoS / reason code. */
function subackReason(code) {
  if (code === 0 || code === 1 || code === 2) return `granted QoS ${code}`;
  if (code === 0x80) return 'Subscription refused by the broker (not authorized or invalid filter)';
  return REASON_V5[code] || `refused (0x${Number(code).toString(16)})`;
}

const TLS_REASONS = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The broker presented a self-signed certificate. Add its certificate (or CA) under TLS → CA certificate.',
  SELF_SIGNED_CERT_IN_CHAIN: 'The broker certificate chains to a CA that is not trusted. Add the CA certificate under TLS → CA certificate.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The broker certificate could not be verified: its issuing CA is unknown or the chain is incomplete. Add the CA certificate.',
  UNABLE_TO_GET_ISSUER_CERT: 'The issuer of the broker certificate is unknown. Add the CA certificate.',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'The issuer of the broker certificate is not in the trust store. Add the CA certificate.',
  CERT_HAS_EXPIRED: 'The broker certificate has expired.',
  CERT_NOT_YET_VALID: 'The broker certificate is not valid yet (check the system clock).',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The broker certificate does not match the host name (hostname mismatch). Check the host, or set the SNI server name.',
  CERT_REVOKED: 'The broker certificate has been revoked.',
  CERT_SIGNATURE_FAILURE: 'The broker certificate signature is invalid.',
  ERR_SSL_WRONG_VERSION_NUMBER: 'The port does not speak TLS (wrong port, or the broker expects plain MQTT).',
  ERR_SSL_TLSV1_ALERT_UNKNOWN_CA: 'The broker does not trust our client certificate (unknown CA).',
  ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE: 'The broker rejected our client certificate.',
  ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED: 'The broker rejected our client certificate: it has expired.',
  ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED: 'The broker requires a client certificate (mutual TLS) and none was sent.',
  ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE: 'TLS handshake failed (no common cipher/ALPN, or a client certificate is required).',
  ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL: 'The broker did not accept any offered ALPN protocol.',
  ERR_SSL_UNSUPPORTED_PROTOCOL: 'The broker only offers a TLS version below the configured minimum.',
  ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION: 'No common TLS version with the broker.',
  ERR_OSSL_EVP_BAD_DECRYPT: 'The client key could not be decrypted (wrong passphrase).',
  ERR_OSSL_PEM_NO_START_LINE: 'A certificate or key is not valid PEM.',
  ERR_OSSL_X509_KEY_VALUES_MISMATCH: 'The client key does not match the client certificate.',
};

const NET_REASONS = {
  ENOTFOUND: 'Host name not found (DNS lookup failed).',
  EAI_AGAIN: 'DNS lookup timed out (temporary failure).',
  ECONNREFUSED: 'Connection refused: nothing is listening on that host/port, or a firewall rejected it.',
  ECONNRESET: 'Connection reset by the broker or a middlebox.',
  ETIMEDOUT: 'Connection timed out (host unreachable or port filtered).',
  EHOSTUNREACH: 'Host unreachable.',
  ENETUNREACH: 'Network unreachable.',
  EPIPE: 'Connection closed while writing.',
};

const TLS_CODE_RE = /CERT|SSL|TLS|SELF_SIGNED|ISSUER|LEAF|OSSL/;

/**
 * Classify an error from mqtt.js / net / tls.
 * @param {any} err
 * @param {number} [protocolVersion]
 * @returns {{kind: 'auth'|'tls'|'network'|'protocol'|'config'|'other', reason: string, code?: string|number}}
 */
function classifyError(err, protocolVersion = 4) {
  if (!err) return { kind: 'other', reason: 'unknown error' };
  const code = err.code;
  if (typeof code === 'number') {
    if (isAuthCode(code, protocolVersion)) return { kind: 'auth', reason: connackReason(code, protocolVersion), code };
    return { kind: 'protocol', reason: connackReason(code, protocolVersion), code };
  }
  if (err.auth || code === 'E_CREDENTIALS' || code === 'E_SECRET' || code === 'E_JWT') return { kind: 'auth', reason: err.message, code };
  if (code === 'E_CONFIG' || code === 'E_SCHEMA' || code === 'E_LOCKED') return { kind: 'config', reason: err.message, code };
  if (code && TLS_REASONS[code]) return { kind: 'tls', reason: TLS_REASONS[code], code };
  if (code && NET_REASONS[code]) return { kind: 'network', reason: NET_REASONS[code], code };
  if (code && TLS_CODE_RE.test(code)) return { kind: 'tls', reason: `TLS error: ${err.message}`, code };
  if (/TLS not authorized|certificate|self.signed|handshake/i.test(err.message || '')) return { kind: 'tls', reason: `TLS error: ${err.message}`, code };
  if (/Connection refused: /.test(err.message || '')) return { kind: 'protocol', reason: err.message, code };
  return { kind: 'network', reason: err.message || String(err), code };
}

module.exports = { connackReason, subackReason, isAuthCode, classifyError, TLS_REASONS, NET_REASONS, CONNACK_V3, REASON_V5 };
