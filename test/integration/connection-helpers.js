/**
 * In-process aedes brokers for lib/connection integration tests.
 * startBroker({transport: 'tcp'|'tls'|'mtls'|'ws'|'wss', certs, wsPath, ...handlers})
 */
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { Aedes } from 'aedes';
import { WebSocketServer, createWebSocketStream } from 'ws';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const { ensureCerts, hasOpenssl } = require('../certs/gen.js');

/**
 * @param {object} o
 * @param {'tcp'|'tls'|'mtls'|'ws'|'wss'} [o.transport]
 * @param {any} [o.certs]           output of ensureCerts()
 * @param {{cert: string, key: string}} [o.serverCert]  defaults to certs.server
 * @param {string} [o.wsPath]       only accept WebSocket upgrades on this path
 * @param {Function} [o.authenticate]
 * @param {Function} [o.authorizePublish]
 * @param {Function} [o.authorizeSubscribe]
 * @param {Function} [o.preConnect]
 */
export async function startBroker(o = {}) {
  const aedes = await Aedes.createBroker();
  for (const h of ['authenticate', 'authorizePublish', 'authorizeSubscribe', 'preConnect']) if (o[h]) aedes[h] = o[h];
  const transport = o.transport || 'tcp';
  const sc = o.serverCert || (o.certs && o.certs.server);
  const tlsOpts = sc ? { cert: sc.cert, key: sc.key } : {};
  if (transport === 'mtls') Object.assign(tlsOpts, { ca: o.certs.ca.cert, requestCert: true, rejectUnauthorized: true });
  const events = { connects: [], disconnects: [], published: [], upgrades: [] };
  aedes.on('client', (c) => events.connects.push(c.id));
  aedes.on('clientDisconnect', (c) => events.disconnects.push(c.id));
  aedes.on('publish', (p, c) => { if (c) events.published.push({ topic: p.topic, payload: p.payload, qos: p.qos, retain: p.retain, dup: p.dup, clientId: c.id }); });

  let server;
  if (transport === 'tcp') server = net.createServer(aedes.handle);
  else if (transport === 'tls' || transport === 'mtls') server = tls.createServer(tlsOpts, aedes.handle);
  else {
    server = transport === 'wss' ? https.createServer(tlsOpts) : http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      events.upgrades.push(req.url);
      const path = req.url.split('?')[0];
      if (o.wsPath && path !== o.wsPath) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => aedes.handle(createWebSocketStream(ws), req));
    });
  }
  const sockets = new Set();
  server.on(transport === 'tls' || transport === 'mtls' ? 'secureConnection' : 'connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('tlsClientError', () => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    aedes,
    server,
    port,
    events,
    /** find the aedes client object by id */
    client(id) {
      return aedes.clients[id];
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => aedes.close(() => r()));
      await new Promise((r) => server.close(() => r()));
    },
  };
}

/** Wait until predicate() is truthy (polling). */
export async function waitFor(predicate, { timeout = 5000, interval = 10, what = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await predicate();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

export const quietLog = { debug() {}, info() {}, warn() {}, error() {} };
