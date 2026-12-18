'use strict';
/**
 * outbound_writes — host role: NF writes to ingested points (delivered by the
 * command service to the app's driver, see lib/engine/driver-server.js) are
 * published to the remote device (docs/behaviors.md#outbound_writes).
 *
 * `onWrites(writes, ctx)` receives `[{point, value, priority, relinquish,
 * command}]`, groups them with `roles.host.writes.group`, and either
 *  - renders and publishes the host `writes` route through
 *    `api.publish(route, {group, writes, trigger: 'write'})`, or
 *  - when `writes.document` is set, renders `writes.patch` and emits
 *    `document.patch` `{document, key, device, patch, writes}` for the
 *    `document` behavior (UDMI backend: patch config, publish).
 * It then confirms each write (`writes.confirm`): none | echo (an inbound
 * value equal to the written one, seen in afterInbound) | ack_field (a
 * `write.ack` event, or `kind: ack` route results), with a timeout, and
 * returns per-write `{uuid, ok, error}` for the driver reply.
 */

const { parseDuration, valuesEqual } = require('../nf/values');

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    route: { type: 'string', default: 'writes' },
    writes: { type: 'object' },
    ackEvent: { type: 'string', default: 'write.ack' },
    confirmRelinquish: { type: 'boolean', default: false },
    patchEvent: { type: 'string', default: 'document.patch' },
  },
};

function findWritesCfg(api, options) {
  if (options.writes) return options.writes;
  const p = api.protocol || {};
  return (p.writes) || (p.roles && p.roles.host && p.roles.host.writes)
    || (p.definition && p.definition.roles && p.definition.roles.host && p.definition.roles.host.writes)
    || (p.source && p.source.roles && p.source.roles.host && p.source.roles.host.writes) || {};
}

function parseConfirm(c) {
  if (!c) return { mode: 'none', ms: 0 };
  if (typeof c === 'string') {
    const [mode, d] = c.split(':');
    return { mode, ms: d ? parseDuration(d) : 10000 };
  }
  return { mode: c.mode || 'none', ms: c.timeout !== undefined ? parseDuration(c.timeout) : 10000 };
}

function create(options = {}, api = {}) {
  const log = api.log || { debug() {}, info() {}, warn() {}, error() {} };
  const clock = api.clock || require('../clock');
  const template = options.template || api.template || require('../template');
  const cfg = findWritesCfg(api, options);
  const routeName = options.route || 'writes';
  const ackEvent = options.ackEvent || 'write.ack';
  const patchEvent = options.patchEvent || 'document.patch';
  const confirm = parseConfirm(cfg.confirm);
  const counters = { writes: 0, published: 0, confirmed: 0, failed: 0, timeouts: 0 };
  const recent = [];

  const groupC = typeof cfg.group === 'string' ? template.compileValue(cfg.group, { path: 'roles.host.writes.group' })
    : cfg.group && typeof cfg.group.evaluate === 'function' ? cfg.group : null;
  const patchC = cfg.document && cfg.patch !== undefined
    ? (cfg.patch && typeof cfg.patch.evaluate === 'function' ? cfg.patch : template.compileTemplate(cfg.patch, { path: 'roles.host.writes.patch', patch: true }))
    : null;

  /** uuid -> [{value, resolve, timer, kind}] waiting for confirmation */
  const waiting = new Map();
  const offs = [];

  function baseCtx(ctx) {
    return Object.assign({ params: api.params || {}, integration: api.integration || {}, now: clock.now() }, ctx || {});
  }

  function wait(uuid, value, kind) {
    return new Promise((resolve) => {
      const entry = { value, kind, resolve: null, timer: null };
      entry.timer = clock.setTimeout(() => {
        remove(uuid, entry);
        counters.timeouts++;
        resolve({ ok: false, error: `no ${kind} confirmation within ${confirm.ms} ms` });
      }, confirm.ms);
      entry.resolve = (r) => { clock.clearTimeout(entry.timer); remove(uuid, entry); resolve(r); };
      if (!waiting.has(uuid)) waiting.set(uuid, []);
      waiting.get(uuid).push(entry);
    });
  }
  function remove(uuid, entry) {
    const l = waiting.get(uuid);
    if (!l) return;
    const i = l.indexOf(entry);
    if (i >= 0) l.splice(i, 1);
    if (!l.length) waiting.delete(uuid);
  }

  function onValue(uuid, value) {
    const l = waiting.get(uuid);
    if (!l) return;
    for (const e of [...l]) if (e.kind === 'echo' && valuesEqual(e.value, value)) e.resolve({ ok: true });
  }

  /** ack data: {uuid|point: {uuid}, ok?, value_state?, status?, state?, message?} */
  function onAck(a) {
    if (!a) return;
    const list = Array.isArray(a) ? a : [a];
    for (const x of list) {
      const uuid = x.uuid || (x.point && x.point.uuid);
      const l = uuid && waiting.get(uuid);
      if (!l) continue;
      const st = x.value_state || x.state || x.status;
      let ok = x.ok;
      if (ok === undefined) {
        if (st === 'applied' || st === 'ok' || st === true) ok = true;
        else if (st === 'updating' || st === undefined || st === null) continue; // still in progress
        else ok = false;
      }
      for (const e of [...l]) if (e.kind === 'ack') e.resolve(ok ? { ok: true } : { ok: false, error: x.message || `device reported ${st}` });
    }
  }

  async function onWrites(writes, ctx = {}) {
    if (!Array.isArray(writes) || !writes.length) return { handled: true, results: [] };
    counters.writes += writes.length;
    const groups = new Map();
    for (const w of writes) {
      let key = '';
      if (groupC) {
        try { key = await groupC.evaluate(Object.assign(baseCtx(ctx), { w, point: w.point, p: w.point })); } catch (e) { log.warn('outbound_writes: group failed', { error: e.message }); }
      }
      key = key === undefined || key === null ? '' : String(key);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(w);
    }
    const results = [];
    for (const [key, list] of groups) {
      const device = list[0].point && list[0].point.device;
      // register waiters before publishing: the echo may arrive at once
      const waits = list.map((w) => {
        const uuid = w.point && w.point.uuid;
        if (confirm.mode === 'none' || (w.relinquish && !options.confirmRelinquish)) return Promise.resolve({ ok: true });
        if (confirm.mode === 'echo') return wait(uuid, w.value, 'echo');
        if (confirm.mode === 'ack_field') return wait(uuid, w.value, 'ack');
        return Promise.resolve({ ok: true });
      });
      try {
        if (cfg.document) {
          const patch = patchC ? await patchC.evaluate(Object.assign(baseCtx(ctx), { writes: list, group: { key, device } })) : undefined;
          await api.emit(patchEvent, { document: cfg.document, key, device, patch, writes: list });
        } else {
          await api.publish(routeName, { group: { key, device, points: list.map((w) => w.point) }, writes: list, trigger: 'write' });
        }
        counters.published++;
      } catch (e) {
        for (const w of list) {
          const uuid = w.point && w.point.uuid;
          for (const en of [...(waiting.get(uuid) || [])]) en.resolve({ ok: false, error: e.message });
        }
        log.warn('outbound_writes: publish failed', { group: key, error: e.message });
      }
      const outcomes = await Promise.all(waits);
      list.forEach((w, i) => {
        const r = outcomes[i];
        if (r.ok) counters.confirmed++; else counters.failed++;
        const res = { uuid: w.point && w.point.uuid, ok: r.ok, error: r.ok ? undefined : r.error };
        results.push(res);
        recent.push(Object.assign({ ts: clock.now(), value: w.value, relinquish: !!w.relinquish, group: key }, res));
        while (recent.length > 100) recent.shift();
      });
    }
    return { handled: true, results, errors: results.filter((r) => !r.ok).map((r) => ({ uuid: r.uuid, message: r.error })) };
  }

  return {
    onWrites,
    async start() {
      if (typeof api.on === 'function') {
        offs.push(api.on(ackEvent, (d) => onAck(d)));
        offs.push(api.on('points:update', (u) => u && onValue(u.uuid, u.value)));
      }
    },
    async stop() {
      for (const off of offs) if (typeof off === 'function') off();
      for (const [, l] of waiting) for (const e of [...l]) e.resolve({ ok: false, error: 'stopped' });
    },
    afterInbound(route, ctx, result) {
      const kinds = [].concat(route && route.kind || []);
      for (const p of (result && result.points) || []) {
        if (!p || !p.uuid) continue;
        if (kinds.includes('ack')) onAck({ uuid: p.uuid, value_state: p.value_state ?? p.value, message: p.message });
        else if (p.value !== undefined) onValue(p.uuid, p.value);
      }
      if (kinds.includes('ack') && result && Array.isArray(result.acks)) onAck(result.acks);
    },
    ack: onAck,
    status() { return { route: cfg.document ? `document:${cfg.document}` : routeName, confirm, waiting: [...waiting.values()].reduce((n, l) => n + l.length, 0), counters: { ...counters }, recent: recent.slice(-20) }; },
  };
}

module.exports = { name: 'outbound_writes', roles: ['host'], optionsSchema, create };
