'use strict';
/**
 * Localhost HTTP server inside the engine process (internals §8):
 *
 *   POST /driver/write   hplv1.WriteRequest (protojson) → hplv1.WriteReply
 *   POST /driver/read    hplv1.ReadRequest → hplv1.ReadReply (last known value per point)
 *   POST /driver/status  GetDriverStatusRequest → GetDriverStatusReply (one device per host integration)
 *   GET  /admin/health | /admin/status | /admin/messages?integration=&limit=
 *   POST /admin/preview {integration, device, group, route, inbound}
 *   POST /admin/reload
 *   POST /admin/test-connection {connection | profile}
 *
 * The NF command service resolves a point's driver from the layer named by point.hplDriver and
 * POSTs protojson to layer.driver.url.write (gobac src/common/driver.go HttpDriver). All host
 * points live on the one app layer ("mqtt", app.json), so writes are routed by the point's
 * `integration` attribute (splitAttrs of the app layer), and the reply is sent after that
 * integration's confirmation (outbound_writes / confirm policy). HTTP status is ignored by NF:
 * driver endpoints always reply 200 with a protojson reply; success is `{}`.
 *
 * Binds 127.0.0.1 only. There is no authentication: anything on the host can call it, which is
 * the same trust level as the NF services that call it.
 */
const http = require('http');
const { URL } = require('url');
const { fromHplValue, toHplValue } = require('./hplvalue');
const { errMessage, nullLog } = require('./util');

const MAX_BODY = 16 * 1024 * 1024;

/**
 * @param {{engine: any, port?: number, host?: string, log?: any}} opts
 */
function createDriverServer(opts) {
  const engine = opts.engine;
  const log = opts.log || nullLog;
  const host = opts.host || '127.0.0.1';
  const wantPort = opts.port === undefined ? Number(process.env.MQTT_BRIDGE_PORT) || 47071 : opts.port;
  const counters = { writes: 0, writeErrors: 0, reads: 0, status: 0, admin: 0, badRequests: 0 };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log.error('driver server error', { error: errMessage(e), url: req.url });
      // The command service ignores HTTP status and parses the body as a reply proto, so driver
      // endpoints always answer 200 with a well-formed reply.
      if (String(req.url || '').startsWith('/driver/')) send(res, 200, {});
      else send(res, 500, { error: errMessage(e) });
    });
  });
  server.keepAliveTimeout = 65000;

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'POST' && p === '/driver/write') {
      const body = await readJson(req, res);
      if (body === undefined) return;
      return send(res, 200, await driverWrite(body));
    }
    if (req.method === 'POST' && p === '/driver/read') {
      const body = await readJson(req, res);
      if (body === undefined) return;
      return send(res, 200, driverRead(body));
    }
    if (req.method === 'POST' && p === '/driver/status') {
      await readJson(req, res, true);
      counters.status++;
      return send(res, 200, driverStatus());
    }
    if (p.startsWith('/admin/')) {
      counters.admin++;
      const action = p.slice('/admin/'.length);
      const body = req.method === 'POST' ? await readJson(req, res, true) : {};
      if (body === undefined) return;
      return admin(action, body || {}, url, res);
    }
    send(res, 404, { error: `not found: ${req.method} ${p}` });
  }

  /**
   * @param {any} body hplv1.WriteRequest protojson
   */
  async function driverWrite(body) {
    const writes = Array.isArray(body && body.writes) ? body.writes : [];
    /** @type {{uuid: string, error: {message: string}}[]} */
    const errors = [];
    /** @type {Map<any, any[]>} */
    const byIntegration = new Map();
    for (const w of writes) {
      const point = (w && w.point) || {};
      const uuid = point.uuid;
      counters.writes++;
      if (!uuid) {
        errors.push({ uuid: '', error: { message: 'write has no point uuid' } });
        continue;
      }
      const integ = engine.integrationForPoint(point);
      if (!integ) {
        errors.push({ uuid, error: { message: `no running MQTT integration owns point ${uuid}` } });
        continue;
      }
      let value;
      try {
        const wv = (w && w.value) || {};
        if (wv.any !== undefined && wv.normalized === undefined) throw new Error('only normalized values are supported');
        value = fromHplValue(wv.normalized).value;
      } catch (e) {
        errors.push({ uuid, error: { message: errMessage(e) } });
        continue;
      }
      const opts = (w && w.options) || {};
      const dopts = opts.driverOptions || opts.driver_options || {};
      const prio = dopts.operationPriority ?? dopts.operation_priority;
      if (!byIntegration.has(integ)) byIntegration.set(integ, []);
      byIntegration.get(integ).push({ uuid, value, priority: prio === undefined ? undefined : Number(prio), point });
    }
    await Promise.all([...byIntegration.entries()].map(async ([integ, items]) => {
      try {
        const errs = await integ.handleDriverWrites(items, { source: 'driver' });
        for (const e of errs || []) errors.push({ uuid: e.uuid, error: { message: e.message || 'write failed' } });
      } catch (e) {
        for (const i of items) errors.push({ uuid: i.uuid, error: { message: errMessage(e) } });
      }
    }));
    counters.writeErrors += errors.length;
    // Success is an empty WriteReply.
    return errors.length ? { errors } : {};
  }

  /**
   * Reply with the true current value (the command service saves it before the first write of a
   * command and writes it back on Clear/Cancel).
   * @param {any} body hplv1.ReadRequest protojson
   */
  function driverRead(body) {
    const reads = Array.isArray(body && body.reads) ? body.reads : [];
    const results = [];
    const errors = [];
    for (const r of reads) {
      const point = (r && r.point) || {};
      counters.reads++;
      if (!point.uuid) continue;
      const integ = engine.integrationForPoint(point);
      const cur = integ ? integ.currentValue(point.uuid) : null;
      if (!cur) {
        errors.push({ uuid: point.uuid, error: { message: 'no current value known for point' } });
        continue;
      }
      results.push({ uuid: point.uuid, hplValue: toHplValue(cur.value, cur.ts) });
    }
    const reply = {};
    if (results.length) reply.results = results;
    if (errors.length) reply.errors = errors;
    return reply;
  }

  function driverStatus() {
    const devices = [];
    for (const integ of engine.integrations ? engine.integrations.values() : []) {
      if (integ.role !== 'host') continue;
      let status = 'STATUS_DISABLED';
      if (integ.state === 'running') status = integ.connected ? 'STATUS_CONNECTED' : 'STATUS_CONNECTING';
      else if (integ.state === 'error') status = 'STATUS_ERROR';
      devices.push({ name: integ.id, status });
    }
    return { devices };
  }

  /**
   * @param {string} action @param {any} body @param {URL} url @param {http.ServerResponse} res
   */
  async function admin(action, body, url, res) {
    try {
      switch (action) {
        case 'health':
          return send(res, 200, engine.health ? engine.health() : { ok: true });
        case 'status': {
          const st = Object.assign(engine.status(), { server: { port: api.port, counters } });
          const nm = Number(body.messages || url.searchParams.get('messages') || 0);
          const na = Number(body.audit || url.searchParams.get('audit') || 0);
          st.messages = nm ? engine.recentMessages(undefined, nm) : [];
          st.audit = na && engine.audit ? engine.audit(na) : [];
          return send(res, 200, st);
        }
        case 'reset-pinned':
          if (!body.integration) return send(res, 400, { error: 'integration is required' });
          return send(res, 200, await engine.resetPinned(body.integration, body.uuids));
        case 'messages': {
          const id = body.integration || url.searchParams.get('integration');
          const limit = Number(body.limit || url.searchParams.get('limit') || 100);
          return send(res, 200, { messages: engine.recentMessages(id || undefined, limit) });
        }
        case 'preview': {
          const id = body.integration || url.searchParams.get('integration');
          if (!id) return send(res, 400, { error: 'integration is required' });
          return send(res, 200, await engine.preview(id, body));
        }
        case 'reload':
          return send(res, 200, await engine.reload());
        case 'test-connection':
          return send(res, 200, await engine.testConnection(body));
        default:
          return send(res, 404, { error: `unknown admin action ${action}` });
      }
    } catch (e) {
      return send(res, 500, { error: errMessage(e), code: /** @type {any} */ (e).code });
    }
  }

  /**
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {boolean} [allowEmpty]
   * @returns {Promise<any>} undefined after a 400 has been sent
   */
  function readJson(req, res, allowEmpty) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          counters.badRequests++;
          send(res, 413, { error: 'request too large' });
          req.destroy();
          resolve(undefined);
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8').trim();
        if (!txt) return resolve(allowEmpty ? {} : {});
        try {
          resolve(JSON.parse(txt));
        } catch (e) {
          counters.badRequests++;
          send(res, 400, { error: `invalid JSON: ${errMessage(/** @type {Error} */ (e))}` });
          resolve(undefined);
        }
      });
      req.on('error', () => resolve(undefined));
    });
  }

  const api = {
    server,
    counters,
    port: /** @type {number|null} */ (null),
    /** @returns {Promise<number>} the bound port */
    start() {
      return new Promise((resolve, reject) => {
        const onErr = (e) => {
          server.removeListener('listening', onOk);
          reject(e);
        };
        const onOk = () => {
          server.removeListener('error', onErr);
          const addr = server.address();
          api.port = typeof addr === 'object' && addr ? addr.port : wantPort;
          log.info('driver/admin server listening', { host, port: api.port });
          resolve(api.port);
        };
        server.once('error', onErr);
        server.once('listening', onOk);
        server.listen(wantPort, host);
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (!server.listening) return resolve(undefined);
        server.close(() => resolve(undefined));
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
    get listening() {
      return server.listening;
    },
    // exposed for tests
    driverWrite,
    driverRead,
    driverStatus,
  };
  return api;
}

/** @param {http.ServerResponse} res @param {number} code @param {any} body */
function send(res, code, body) {
  if (res.headersSent) return;
  const txt = JSON.stringify(body === undefined ? {} : body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(txt) });
  res.end(txt);
}

module.exports = { createDriverServer };
