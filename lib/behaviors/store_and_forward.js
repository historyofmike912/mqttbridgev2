'use strict';
/**
 * store_and_forward — while the MQTT connection is down, queue outbound data
 * to a bounded disk queue, and replay it in order on reconnect
 * (docs/behaviors.md#store_and_forward).
 *
 * Two modes:
 *  - `values` (default): intercepts `beforeRender` while offline, saves the
 *    route name, group and point values (with their original ts), and skips
 *    the render. On reconnect each entry is re-rendered through
 *    `api.publish(route, {group, points, trigger})` with `p.historical = true`,
 *    so EventTime-style fields carry the original observation time.
 *  - `messages`: the engine hands already-rendered messages to `capture()`
 *    when a publish fails or the connection is down; replay goes through
 *    `api.publishRaw`.
 *
 * The queue is a JSONL file `local/state/<integration>.sf.jsonl` (next to the
 * integration's store file), bounded by maxMessages / maxBytes, with a
 * drop-oldest (default) or drop-newest policy.
 */

const fs = require('fs');
const path = require('path');
const { parseDuration } = require('../nf/values');

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { enum: ['values', 'messages'], default: 'values' },
    maxMessages: { type: 'integer', minimum: 1, default: 10000 },
    maxBytes: { type: 'integer', minimum: 1024, default: 10485760 },
    policy: { enum: ['drop-oldest', 'drop-newest'], default: 'drop-oldest' },
    routes: { type: 'array', items: { type: 'string' } },
    triggers: { type: 'array', items: { type: 'string' } },
    replayRate: { type: 'number', minimum: 0, default: 0 },
    maxAge: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] },
    preserveOrder: { type: 'boolean', default: true },
    dir: { type: 'string' },
    file: { type: 'string' },
  },
};

function create(options = {}, api = {}) {
  const log = api.log || { debug() {}, info() {}, warn() {}, error() {} };
  const clock = api.clock || require('../clock');
  const mode = options.mode || 'values';
  const maxMessages = options.maxMessages || 10000;
  const maxBytes = options.maxBytes || 10 * 1024 * 1024;
  const policy = options.policy || 'drop-oldest';
  const routesFilter = options.routes ? new Set(options.routes) : null;
  const triggerFilter = new Set(options.triggers || ['interval', 'cov', 'heartbeat']);
  const replayRate = options.replayRate || 0; // messages per second, 0 = as fast as possible
  const maxAgeMs = options.maxAge ? parseDuration(options.maxAge) : null;
  const preserveOrder = options.preserveOrder !== false;
  const id = (api.integration && api.integration.id) || 'integration';
  const file = options.file || path.join(
    options.dir || (api.store && api.store.file ? path.dirname(api.store.file) : path.join(process.cwd(), 'local', 'state')),
    `${id}.sf.jsonl`);

  /** @type {Array<{line: string, bytes: number, entry: any}>} */
  let queue = [];
  let bytes = 0;
  let online = null; // unknown until onConnect/onDisconnect
  let replaying = false;
  let replayNow = false; // set while our own replay publishes
  let writeChain = Promise.resolve();
  const counters = { queued: 0, replayed: 0, dropped: 0, expired: 0, errors: 0 };

  function persistAppend(line) {
    writeChain = writeChain.then(async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.appendFile(file, line + '\n');
    }).catch((e) => { counters.errors++; log.warn('store_and_forward: append failed', { error: e.message }); });
    return writeChain;
  }

  function persistRewrite() {
    const content = queue.map((q) => q.line + '\n').join('');
    writeChain = writeChain.then(async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await fs.promises.writeFile(tmp, content);
      await fs.promises.rename(tmp, file);
    }).catch((e) => { counters.errors++; log.warn('store_and_forward: rewrite failed', { error: e.message }); });
    return writeChain;
  }

  async function load() {
    let txt = '';
    try { txt = await fs.promises.readFile(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') log.warn('store_and_forward: load failed', { error: e.message }); return; }
    queue = [];
    bytes = 0;
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const b = Buffer.byteLength(line) + 1;
        queue.push({ line, bytes: b, entry });
        bytes += b;
      } catch (_) { counters.errors++; }
    }
    if (queue.length) log.info('store_and_forward: loaded queue', { messages: queue.length, bytes });
  }

  /** Add an entry; applies bounds and policy. Returns true if stored. */
  function push(entry) {
    const line = JSON.stringify(entry);
    const b = Buffer.byteLength(line) + 1;
    if (b > maxBytes) { counters.dropped++; return false; }
    let rewrite = false;
    while (queue.length && (queue.length + 1 > maxMessages || bytes + b > maxBytes)) {
      if (policy === 'drop-newest') { counters.dropped++; return false; }
      const old = queue.shift();
      bytes -= old.bytes;
      counters.dropped++;
      rewrite = true;
    }
    queue.push({ line, bytes: b, entry });
    bytes += b;
    counters.queued++;
    if (rewrite) persistRewrite(); else persistAppend(line);
    return true;
  }

  function snapshotPoints(points) {
    return (points || []).map((p) => {
      const c = {};
      for (const [k, v] of Object.entries(p)) {
        if (k.startsWith('_') || typeof v === 'function') continue;
        c[k] = v;
      }
      return c;
    });
  }

  function isOffline() {
    if (online !== null) return !online;
    const st = api.connection && typeof api.connection.stats === 'function' ? api.connection.stats().state : null;
    return st !== null && st !== 'connected';
  }

  /**
   * Engine entry point for `messages` mode (and failed publishes in any mode):
   * store an already-rendered message.
   * @param {{topic: string, payload: Buffer|string|object, qos?: number, retain?: boolean, properties?: object, route?: string, codec?: string}} m
   */
  function capture(m) {
    if (routesFilter && m.route && !routesFilter.has(m.route)) return false;
    const payload = Buffer.isBuffer(m.payload) ? { b64: m.payload.toString('base64') }
      : typeof m.payload === 'string' ? { text: m.payload } : { tree: m.payload };
    return push({ kind: 'message', at: clock.now(), topic: m.topic, payload, qos: m.qos, retain: m.retain, properties: m.properties, route: m.route, codec: m.codec });
  }

  async function sendEntry(e) {
    if (e.kind === 'message') {
      const payload = e.payload.b64 !== undefined ? Buffer.from(e.payload.b64, 'base64')
        : e.payload.text !== undefined ? Buffer.from(e.payload.text) : e.payload.tree;
      await api.publishRaw({ topic: e.topic, payload, qos: e.qos, retain: e.retain, properties: e.properties, codec: e.codec, historical: true });
      return;
    }
    const points = e.points.map((p) => Object.assign({}, p, { historical: true }));
    await api.publish(e.route, { group: e.group, points, trigger: e.trigger, partial: e.partial, historical: true });
  }

  async function replay() {
    if (replaying || !queue.length) return;
    replaying = true;
    const gap = replayRate > 0 ? 1000 / replayRate : 0;
    try {
      while (queue.length && !isOffline()) {
        const head = queue[0];
        if (maxAgeMs && clock.now() - head.entry.at > maxAgeMs) {
          queue.shift(); bytes -= head.bytes; counters.expired++;
          continue;
        }
        replayNow = true;
        try {
          await sendEntry(head.entry);
        } catch (err) {
          counters.errors++;
          log.warn('store_and_forward: replay publish failed; will retry on next connect', { error: err.message });
          break;
        } finally {
          replayNow = false;
        }
        if (queue[0] === head) { queue.shift(); bytes -= head.bytes; }
        counters.replayed++;
        if (counters.replayed % 100 === 0) await persistRewrite();
        if (gap) await new Promise((r) => clock.setTimeout(r, gap));
      }
    } finally {
      replaying = false;
      await persistRewrite();
    }
  }

  return {
    capture,
    replay,
    isOffline,
    size() { return { messages: queue.length, bytes }; },
    peek() { return queue.map((q) => q.entry); },
    flush() { return writeChain; },
    async start() { await load(); },
    async stop() { await writeChain; },
    async onConnect() {
      online = true;
      replay().catch((e) => log.warn('store_and_forward: replay failed', { error: e.message }));
    },
    async onDisconnect() { online = false; },
    beforeRender(route, ctx) {
      if (mode !== 'values' || replayNow) return undefined;
      if (routesFilter && !routesFilter.has(route.name)) return undefined;
      if (!triggerFilter.has(ctx.trigger)) return undefined;
      const queueBehind = preserveOrder && (replaying || queue.length > 0) && !isOffline();
      if (!isOffline() && !queueBehind) return undefined;
      push({
        kind: 'values', at: clock.now(), route: route.name, trigger: ctx.trigger, partial: !!ctx.partial,
        group: ctx.group ? { key: ctx.group.key, device: ctx.group.device, asset: ctx.group.asset } : undefined,
        points: snapshotPoints(ctx.points),
      });
      if (queueBehind && !replaying) replay().catch(() => {});
      return { skip: true };
    },
    status() { return { mode, online: !isOffline(), replaying, file, messages: queue.length, bytes, maxMessages, maxBytes, policy, counters: { ...counters } }; },
  };
}

module.exports = { name: 'store_and_forward', roles: ['edge'], optionsSchema, create };
