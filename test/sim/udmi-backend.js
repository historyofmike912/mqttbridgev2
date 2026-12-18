#!/usr/bin/env node
'use strict';
/**
 * UDMI 1.5.2 backend simulator, for testing the udmi edge role (NF as a
 * gateway). Watches devices and drives them through config.
 *
 *  - subscribes /r/{registry}/d/+/{state,events/pointset,events/system} and
 *    prints a compact view (values, value_state, last_config, logentries);
 *  - keeps a full desired config per device (never patches) and publishes it
 *    retained at QoS 1 whenever it changes; the config echoes the device's
 *    latest state_etag unless --no-etag;
 *  - one-shot actions, then keeps watching (or exits with --once):
 *      --set AHU-1/supply_air_temperature_setpoint=21   (repeatable; value is JSON)
 *      --clear AHU-1/supply_air_temperature_setpoint    (relinquish: drop set_value)
 *      --expiry 5m                                      (set_value_expiry from now)
 *      --rate AHU-1=60 --limit AHU-1=5                  (sample_rate_sec / sample_limit_sec)
 *      --select AHU-1=sat,sp                            (point selection)
 *      --loglevel 100                                   (system.min_loglevel)
 *      --garbage AHU-1                                  (send an unparseable config)
 *  - waits up to --wait s for each written point's value_state and reports it.
 *
 *   node test/sim/udmi-backend.js --url mqtt://localhost:1883 --registry ZZ-TEST \
 *     --set AHU-1/supply_air_temperature_setpoint=21 --expiry 10m --wait 30
 */

const fs = require('fs');

function parseArgs(argv) {
  const o = { url: 'mqtt://localhost:1883', registry: 'ZZ-TEST', sets: [], clears: [], rates: [], limits: [], selects: [], garbage: [], wait: 20, etag: true, once: false, settle: 2 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    switch (a) {
      case '--url': o.url = v(); break;
      case '--registry': o.registry = v(); break;
      case '--set': o.sets.push(v()); break;
      case '--clear': o.clears.push(v()); break;
      case '--expiry': o.expiry = v(); break;
      case '--rate': o.rates.push(v()); break;
      case '--limit': o.limits.push(v()); break;
      case '--select': o.selects.push(v()); break;
      case '--loglevel': o.loglevel = Number(v()); break;
      case '--garbage': o.garbage.push(v()); break;
      case '--wait': o.wait = Number(v()); break;
      case '--settle': o.settle = Number(v()); break;
      case '--no-etag': o.etag = false; break;
      case '--once': o.once = true; break;
      case '--username': o.username = v(); break;
      case '--password': o.password = v(); break;
      case '--ca': o.ca = v(); break;
      case '--cert': o.cert = v(); break;
      case '--key': o.key = v(); break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(s));
  if (!m) throw new Error(`bad duration ${s}`);
  return Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 's'];
}

function parseValue(s) { try { return JSON.parse(s); } catch { return s; } }

/** Desired config per device; pure, so it can be unit tested. */
function createDesired() {
  const docs = new Map();
  const doc = (d) => { if (!docs.has(d)) docs.set(d, { version: '1.5.2', pointset: { points: {} } }); return docs.get(d); };
  return {
    docs,
    set(device, point, value) { (doc(device).pointset.points[point] ||= {}).set_value = value; },
    clear(device, point) { const p = doc(device).pointset.points[point]; if (p) delete p.set_value; else doc(device).pointset.points[point] = {}; },
    rate(device, sec) { doc(device).pointset.sample_rate_sec = sec; },
    limit(device, sec) { doc(device).pointset.sample_limit_sec = sec; },
    select(device, names) { const pts = doc(device).pointset.points; for (const n of names) pts[n] ||= {}; for (const n of Object.keys(pts)) if (!names.includes(n)) delete pts[n]; },
    loglevel(device, lvl) { doc(device).system = Object.assign({}, doc(device).system, { min_loglevel: lvl }); },
    expiry(device, iso) { if (iso) doc(device).pointset.set_value_expiry = iso; else delete doc(device).pointset.set_value_expiry; },
    render(device, { etag, now = Date.now() } = {}) {
      const d = JSON.parse(JSON.stringify(doc(device)));
      d.timestamp = new Date(now).toISOString();
      if (etag) d.pointset.state_etag = etag; else delete d.pointset.state_etag;
      return d;
    },
  };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 26).map((l) => l.replace(/^ \*\/?\s?/, '')).join('\n') + '\n');
    return;
  }
  const mqtt = require('mqtt');
  const opts = { clientId: `udmi-backend-sim-${process.pid}`, username: o.username, password: o.password, reconnectPeriod: 2000 };
  if (o.ca) opts.ca = fs.readFileSync(o.ca);
  if (o.cert) opts.cert = fs.readFileSync(o.cert);
  if (o.key) opts.key = fs.readFileSync(o.key);
  const client = mqtt.connect(o.url, opts);
  const log = (m) => process.stdout.write(`${new Date().toISOString()} ${m}\n`);
  const desired = createDesired();
  const etags = new Map();
  const waiting = new Map(); // device/point -> {since}
  const touched = new Set();
  const split = (s) => { const i = s.indexOf('/'); return [s.slice(0, i), s.slice(i + 1)]; };
  const kv = (s) => { const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 1)]; };

  for (const s of o.sets) { const [dp, val] = kv(s); const [d, p] = split(dp); desired.set(d, p, parseValue(val)); touched.add(d); waiting.set(`${d}/${p}`, { since: Date.now(), value: parseValue(val) }); }
  for (const s of o.clears) { const [d, p] = split(s); desired.clear(d, p); touched.add(d); }
  for (const s of o.rates) { const [d, v] = kv(s); desired.rate(d, Number(v)); touched.add(d); }
  for (const s of o.limits) { const [d, v] = kv(s); desired.limit(d, Number(v)); touched.add(d); }
  for (const s of o.selects) { const [d, v] = kv(s); desired.select(d, v.split(',').filter(Boolean)); touched.add(d); }
  if (o.loglevel !== undefined) for (const d of touched) desired.loglevel(d, o.loglevel);
  if (o.expiry) for (const d of touched) desired.expiry(d, new Date(Date.now() + parseDuration(o.expiry)).toISOString());

  const sendConfig = (d) => {
    const doc = desired.render(d, { etag: o.etag ? etags.get(d) : undefined });
    client.publish(`/r/${o.registry}/d/${d}/config`, JSON.stringify(doc), { qos: 1, retain: true });
    log(`→ config ${d} ${JSON.stringify(doc)}`);
  };

  client.on('connect', () => {
    log(`connected ${o.url}`);
    client.subscribe([`/r/${o.registry}/d/+/state`, `/r/${o.registry}/d/+/events/pointset`, `/r/${o.registry}/d/+/events/system`], { qos: 1 });
    // give retained state a moment so the config can echo the current etag
    setTimeout(() => {
      for (const d of touched) sendConfig(d);
      for (const d of o.garbage) { client.publish(`/r/${o.registry}/d/${d}/config`, '{"timestamp": ', { qos: 1 }); log(`→ garbage config ${d}`); }
      if (o.once && !waiting.size) setTimeout(() => client.end(true, () => process.exit(0)), 1000);
    }, o.settle * 1000);
  });
  client.on('message', (t, buf) => {
    const m = /^\/r\/[^/]+\/d\/([^/]+)\/(.*)$/.exec(t);
    if (!m) return;
    const [, d, kind] = m;
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { log(`! ${t}: not JSON`); return; }
    if (kind === 'state') {
      const ps = (msg.pointset || {}).points || {};
      if (msg.pointset && msg.pointset.state_etag) etags.set(d, msg.pointset.state_etag);
      const vs = Object.entries(ps).filter(([, p]) => p.value_state || p.status).map(([n, p]) => `${n}=${p.value_state || '-'}${p.status ? ` (${p.status.message})` : ''}`);
      log(`← state ${d} last_config=${msg.system && msg.system.last_config} etag=${msg.pointset && msg.pointset.state_etag} ${vs.join(' ')}`);
      for (const [n, p] of Object.entries(ps)) {
        const w = waiting.get(`${d}/${n}`);
        if (w && p.value_state && p.value_state !== 'updating') {
          log(`✓ ${d}/${n} → ${p.value_state} after ${Date.now() - w.since} ms${p.status ? `: ${p.status.message}` : ''}`);
          waiting.delete(`${d}/${n}`);
        }
      }
    } else if (kind === 'events/pointset') {
      log(`← pointset ${d}${msg.partial_update ? ' (partial)' : ''} ${Object.entries(msg.points || {}).map(([n, p]) => `${n}=${JSON.stringify(p.present_value)}`).join(' ')}`);
    } else if (kind === 'events/system') {
      for (const e of msg.logentries || []) log(`← log ${d} [${e.level}] ${e.category}: ${e.message}`);
    }
    if (o.once && touched.size && !waiting.size) setTimeout(() => client.end(true, () => process.exit(0)), 500);
  });
  client.on('error', (e) => log(`error: ${e.message}`));
  if (waiting.size) {
    setTimeout(() => {
      for (const k of waiting.keys()) log(`✗ ${k}: no value_state within ${o.wait} s`);
      if (o.once) client.end(true, () => process.exit(waiting.size ? 1 : 0));
    }, (o.wait + o.settle) * 1000);
  }
  process.on('SIGINT', () => client.end(true, () => process.exit(0)));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(2); });

module.exports = { createDesired, parseArgs, parseDuration };
