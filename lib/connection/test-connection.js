'use strict';
/**
 * Staged connection diagnostics: dns → tcp → tls → connack → suback → echo.
 * Each stage reports {stage, ok, ms, detail} with a human-readable reason.
 * Stops at the first failing stage.
 */
const dns = require('node:dns');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { resolveConnection, withEndpoint } = require('./resolve');
const { classifyError, connackReason, subackReason, TLS_REASONS, NET_REASONS } = require('./reasons');
const { nullLog } = require('./util');

/**
 * @param {any} profile
 * @param {{secrets?: any, timeoutMs?: number, log?: any, mqtt?: any, vars?: object, testTopic?: string, echo?: boolean, fetch?: Function, skipValidation?: boolean, endpoint?: {host?: string, port?: number}}} [opts]
 *   endpoint: connect somewhere else than the profile/preset says (tunnels, tests)
 * @returns {Promise<{ok: boolean, error?: string, provider?: string, endpoint?: object, warnings?: string[], stages: {stage: string, ok: boolean, ms: number, detail: string, skipped?: boolean, code?: any}[]}>}
 */
async function testConnection(profile, opts = {}) {
  const timeoutMs = opts.timeoutMs || 10000;
  const log = opts.log || nullLog;
  const stages = [];
  let resolved;
  try {
    resolved = await resolveConnection(profile, { secrets: opts.secrets, log, vars: opts.vars, fetch: opts.fetch, skipValidation: opts.skipValidation });
  } catch (e) {
    return { ok: false, error: e.message, errors: e.errors, stages };
  }
  if (opts.endpoint) resolved = withEndpoint(resolved, opts.endpoint);
  const { host, port, transport } = resolved.endpoint;
  const isTls = transport === 'tls' || transport === 'wss';
  const viaProxy = !!resolved.mqttOptions.socksProxy;
  const done = (ok, error) => ({ ok, error, provider: resolved.provider, endpoint: resolved.endpoint, warnings: resolved.warnings, stages });
  const run = async (stage, fn) => {
    const t0 = Date.now();
    try {
      const r = await withTimeout(fn(), timeoutMs, `${stage} timed out after ${timeoutMs} ms`);
      stages.push({ stage, ok: true, ms: Date.now() - t0, detail: r && r.detail ? r.detail : String(r || 'ok'), ...(r && r.skipped ? { skipped: true } : {}) });
      return r || {};
    } catch (e) {
      stages.push({ stage, ok: false, ms: Date.now() - t0, detail: e.reason || e.message, code: e.code });
      return null;
    }
  };

  // 1. DNS
  let address = host;
  let addresses = [host];
  const d = await run('dns', async () => {
    if (viaProxy) return { detail: 'skipped: resolved by the SOCKS proxy', skipped: true };
    if (net.isIP(host)) return { detail: `${host} is an IP address` };
    try {
      const all = await dns.promises.lookup(host, { all: true });
      addresses = all.map((a) => a.address);
      address = addresses[0];
      return { detail: `${host} → ${all.map((a) => a.address).join(', ')}` };
    } catch (e) {
      throw reasonErr(e, NET_REASONS[e.code] ? `${NET_REASONS[e.code]} (${host})` : `DNS lookup of ${host} failed: ${e.message}`);
    }
  });
  if (!d) return done(false, stages[stages.length - 1].detail);

  // 2. TCP
  // Try every resolved address in order (e.g. localhost → ::1 then 127.0.0.1); later stages use the one that answered.
  const t = await run('tcp', async () => {
    if (viaProxy) return { detail: 'skipped: via SOCKS proxy', skipped: true };
    let lastErr;
    for (const a of addresses) {
      try {
        const r = await tcpProbe(a, port);
        address = a;
        return r;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  });
  if (!t) return done(false, stages[stages.length - 1].detail);

  // 3. TLS
  if (isTls) {
    const s = await run('tls', () => (viaProxy ? Promise.resolve({ detail: 'skipped: via SOCKS proxy', skipped: true }) : tlsProbe(host, address, port, resolved.mqttOptions)));
    if (!s) return done(false, stages[stages.length - 1].detail);
  }

  // 4. CONNACK
  const mqttLib = opts.mqtt || require('mqtt');
  let client;
  const c = await run('connack', async () => {
    const r = await mqttConnectOnce(mqttLib, resolved, timeoutMs);
    client = r.client;
    return { detail: r.detail };
  });
  if (!c) return done(false, stages[stages.length - 1].detail);

  try {
    // 5. SUBACK + 6. echo
    const plan = testTopics(resolved, opts.testTopic);
    let subscribed = false;
    const s = await run('suback', async () => {
      if (!plan.subscribe) return { detail: `skipped: ${plan.why}`, skipped: true };
      let granted;
      try {
        granted = await client.subscribeAsync({ [plan.subscribe]: { qos: Math.min(1, resolved.constraints.maxQos) } });
      } catch (err) {
        const rc = typeof err.code === 'number' ? err.code : err.packet && err.packet.granted ? err.packet.granted.find((g) => g & 0x80) : undefined;
        if (rc != null) throw reasonErr(err, `subscribe to '${plan.subscribe}' refused: ${subackReason(rc)}. Check the broker ACL / policy for this client.`);
        throw reasonErr(err, /closed/i.test(err.message)
          ? `the broker closed the connection when we subscribed to '${plan.subscribe}' (subscription not authorized). Check the broker ACL / policy for this client.`
          : `subscribe to '${plan.subscribe}' failed: ${err.message}`);
      }
      const g = granted && granted[0];
      if (!g || g.qos === 128 || g.qos > 2) throw reasonErr(null, `subscribe to '${plan.subscribe}' refused: ${subackReason(g ? g.qos : 128)}. Check the broker ACL / policy for this client.`);
      subscribed = true;
      return { detail: `subscribed to '${plan.subscribe}' (${subackReason(g.qos)})` };
    });
    if (!s) return done(false, stages[stages.length - 1].detail);

    const e = await run('echo', async () => {
      if (opts.echo === false) return { detail: 'skipped: disabled', skipped: true };
      if (!plan.echo || !subscribed) return { detail: `skipped: ${plan.why || 'no test subscription'}`, skipped: true };
      const nonce = crypto.randomBytes(8).toString('hex');
      const mapped = resolved.topicMapper.outbound(plan.echo, {});
      const got = new Promise((resolve) => {
        const onMsg = (topic, payload) => {
          if (payload.toString() === nonce) {
            client.removeListener('message', onMsg);
            resolve();
          }
        };
        client.on('message', onMsg);
      });
      const t0 = Date.now();
      await client.publishAsync(mapped.topic, nonce, { qos: Math.min(1, resolved.constraints.maxQos) });
      await withTimeout(got, Math.min(5000, Math.floor(timeoutMs * 0.8)), `published to '${plan.echo}' but the message did not come back (publish not authorized, or the broker drops it)`);
      return { detail: `round trip via '${plan.echo}' in ${Date.now() - t0} ms` };
    });
    if (!e) return done(false, stages[stages.length - 1].detail);
    return done(true);
  } finally {
    if (client) client.end(true);
  }
}

function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([
    p,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(Object.assign(new Error(msg), { code: 'ETIMEDOUT' })), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

function reasonErr(e, reason) {
  return Object.assign(new Error(reason), { reason, code: e && e.code });
}

function tcpProbe(address, port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: address, port });
    sock.once('connect', () => {
      sock.destroy();
      resolve({ detail: `connected to ${address}:${port}` });
    });
    sock.once('error', (e) => {
      sock.destroy();
      reject(reasonErr(e, `${NET_REASONS[e.code] || e.message} (${address}:${port})`));
    });
  });
}

function tlsProbe(host, address, port, o) {
  return new Promise((resolve, reject) => {
    /** @type {any} */
    const opts = {
      host: address,
      port,
      servername: o.servername || (net.isIP(host) ? undefined : host),
      ca: o.ca,
      cert: o.cert,
      key: o.key,
      passphrase: o.passphrase,
      pfx: o.pfx,
      ALPNProtocols: o.ALPNProtocols,
      minVersion: o.minVersion,
      rejectUnauthorized: o.rejectUnauthorized !== false,
    };
    if (net.isIP(host)) opts.checkServerIdentity = (h, cert) => tls.checkServerIdentity(host, cert);
    let sock;
    try {
      sock = tls.connect(opts);
    } catch (e) {
      reject(reasonErr(e, TLS_REASONS[e.code] || `TLS setup failed: ${e.message}`));
      return;
    }
    sock.once('secureConnect', () => {
      const cert = sock.getPeerCertificate();
      const parts = [`${sock.getProtocol()}`];
      if (sock.alpnProtocol) parts.push(`ALPN ${sock.alpnProtocol}`);
      if (cert && cert.subject) parts.push(`certificate CN=${cert.subject.CN || '?'} issued by ${cert.issuer ? cert.issuer.CN || cert.issuer.O : '?'}, valid until ${cert.valid_to}`);
      if (!sock.authorized) parts.push(`NOT VERIFIED (${sock.authorizationError}) — verification is disabled`);
      if (o.ALPNProtocols && o.ALPNProtocols.length && !sock.alpnProtocol) parts.push(`warning: broker did not select any of ALPN ${o.ALPNProtocols.join(', ')}`);
      sock.destroy();
      resolve({ detail: parts.join('; ') });
    });
    sock.once('error', (e) => {
      sock.destroy();
      const c = classifyError(e);
      reject(reasonErr(e, c.kind === 'tls' ? c.reason : `TLS handshake failed: ${c.reason}`));
    });
  });
}

/** One CONNECT attempt with the resolved options and fresh credentials. */
async function mqttConnectOnce(mqttLib, resolved, timeoutMs) {
  const creds = resolved.credentialSource ? await resolved.credentialSource.next({ force: true }) : {};
  /** @type {any} */
  const o = { ...resolved.mqttOptions, reconnectPeriod: 0, manualConnect: false, connectTimeout: timeoutMs };
  if ('username' in creds) o.username = creds.username;
  if ('password' in creds) o.password = creds.password;
  if (creds.authenticationData) o.properties = { ...(o.properties || {}), authenticationData: creds.authenticationData };
  const presetTransform = o.transformWsUrl;
  o.transformWsUrl = (url, opts, client) => creds.wsUrl || (presetTransform ? presetTransform(url, opts, client) : url);
  const v = o.protocolVersion;
  return new Promise((resolve, reject) => {
    let settled = false;
    let lastErr = null;
    const client = mqttLib.connect(resolved.url, o);
    const fail = (e) => {
      if (settled) return;
      settled = true;
      client.end(true);
      reject(e);
    };
    client.once('connect', (connack) => {
      if (settled) return;
      settled = true;
      const sp = connack && connack.sessionPresent ? ', session present' : '';
      const exp = creds.expiresAt ? `; credentials valid until ${new Date(creds.expiresAt).toISOString()}` : '';
      resolve({ client, detail: `${connackReason(0, v)}${sp} as client '${o.clientId}'${exp}` });
    });
    client.on('error', (e) => {
      lastErr = e;
      if (typeof e.code === 'number') {
        const hint = e.code === 4 || e.code === 5 || e.code === 0x86 || e.code === 0x87 ? ' — check the username/password, token or certificate, and that the client ID is allowed' : '';
        fail(reasonErr(e, `${connackReason(e.code, v)}${hint}`));
      } else {
        fail(reasonErr(e, classifyError(e, v).reason));
      }
    });
    client.once('close', () => {
      if (!settled) fail(reasonErr(lastErr, lastErr ? classifyError(lastErr, v).reason : 'connection closed before CONNACK (wrong protocol/port, or the broker dropped us — e.g. invalid client ID or credentials)'));
    });
  });
}

/** Which topic can we subscribe to / echo through under this provider's topic policy? */
function testTopics(resolved, testTopic) {
  const mapper = resolved.topicMapper;
  const id = resolved.endpoint.clientId.replace(/[^A-Za-z0-9_-]/g, '_');
  switch (resolved.constraints.topicPolicy) {
    case 'fixed': {
      // IoT Hub: we can subscribe to C2D but device-to-cloud messages never come back.
      const subs = mapper.subscribeFilters([{ filter: 'devicebound', qos: 1 }]);
      return { subscribe: subs[0].filter, echo: null, why: 'IoT Hub does not route device-to-cloud messages back to the device' };
    }
    case 'templated': {
      const dev = resolved.endpoint.clientId.split('/').pop();
      return { subscribe: `/devices/${dev}/commands/#`, echo: null, why: 'ClearBlade does not route telemetry back to the device' };
    }
    default: {
      const topic = testTopic || `nf-mqtt-bridge/test/${id}`;
      return { subscribe: topic, echo: topic };
    }
  }
}

module.exports = { testConnection, testTopics };
