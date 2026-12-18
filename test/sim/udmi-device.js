#!/usr/bin/env node
'use strict';
/**
 * UDMI 1.5.2 device simulator (a gateway with proxied devices), for testing
 * the udmi host role (NF as backend) or as a reference for the edge role.
 *
 *  - publishes /r/{registry}/d/{device}/events/pointset every --rate s
 *    (random walk), honoring config sample_rate_sec;
 *  - subscribes /r/{registry}/d/{device}/config; applies the point selection,
 *    sample_rate_sec, and set_value (value_state updating → applied, or
 *    invalid for unknown / read-only points), set_value_expiry (reverts when
 *    it passes), state_etag (rejects a stale etag);
 *  - publishes state (full document, >= 1 s apart) on start, after each
 *    config and on every value_state change; logentries on events/system.
 *
 *   node test/sim/udmi-device.js --url mqtt://localhost:1883 --registry ZZ-TEST \
 *     --device AHU-1 --device AHU-2 \
 *     --points "supply_air_temperature_sensor:Degrees-Celsius,supply_air_temperature_setpoint:Degrees-Celsius:rw" \
 *     [--rate 10] [--username u --password p] [--ca ca.pem] [--fail-writes] [--quiet]
 */

const crypto = require('crypto');
const fs = require('fs');

function parseArgs(argv) {
  const o = { url: 'mqtt://localhost:1883', registry: 'ZZ-TEST', devices: [], points: 'supply_air_temperature_sensor:Degrees-Celsius,supply_air_temperature_setpoint:Degrees-Celsius:rw,supply_fan_run_command::rw', rate: 10, quiet: false, failWrites: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    switch (a) {
      case '--url': o.url = v(); break;
      case '--registry': o.registry = v(); break;
      case '--device': o.devices.push(v()); break;
      case '--points': o.points = v(); break;
      case '--rate': o.rate = Number(v()); break;
      case '--username': o.username = v(); break;
      case '--password': o.password = v(); break;
      case '--ca': o.ca = v(); break;
      case '--cert': o.cert = v(); break;
      case '--key': o.key = v(); break;
      case '--fail-writes': o.failWrites = true; break;
      case '--quiet': o.quiet = true; break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  if (!o.devices.length) o.devices.push('AHU-1');
  return o;
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();

/** One simulated device (pure state machine; transport injected). */
function createDevice({ registry, id, points, publish, now = () => Date.now(), failWrites = false, log = () => {} }) {
  const pts = {};
  for (const p of points) pts[p.name] = { units: p.units || undefined, writable: !!p.writable, value: p.initial ?? Math.round(Math.random() * 200) / 10, base: null, set: null, expiry: null };
  const state = { lastConfig: '1970-01-01T00:00:00.000Z', selection: null, sampleRate: null, valueStates: {}, lastStateAt: 0, stateTimer: null, minLogLevel: 300 };
  const topic = (s) => `/r/${registry}/d/${id}/${s}`;

  function etag() {
    const parts = Object.keys(pts).sort().map((n) => [n, pts[n].units || '', (state.valueStates[n] || {}).value_state || '']);
    return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 8);
  }
  function selected(n) { return !state.selection || state.selection.includes(n); }

  function stateDoc() {
    const points_ = {};
    for (const [n, p] of Object.entries(pts)) {
      if (!selected(n)) continue;
      points_[n] = Object.assign({}, p.units ? { units: p.units } : {}, state.valueStates[n] || {});
    }
    for (const [n, s] of Object.entries(state.valueStates)) if (!pts[n]) points_[n] = s;
    return {
      version: '1.5.2',
      timestamp: iso(now()),
      system: {
        hardware: { make: 'nf-mqtt-bridge', model: 'udmi-device-sim' },
        software: { firmware: '1.0.0' },
        serial_no: `SIM-${id}`,
        last_config: state.lastConfig,
        operation: { operational: true },
      },
      pointset: { state_etag: etag(), points: points_ },
    };
  }

  function sendState() {
    const wait = Math.max(0, state.lastStateAt + 1000 - now());
    if (state.stateTimer) return;
    state.stateTimer = setTimeout(() => {
      state.stateTimer = null;
      state.lastStateAt = now();
      publish(topic('state'), stateDoc(), { qos: 1 });
    }, wait);
  }

  function logs(entries) {
    const shown = entries.filter((e) => e.level >= state.minLogLevel);
    if (shown.length) publish(topic('events/system'), { version: '1.5.2', timestamp: iso(now()), last_config: state.lastConfig, logentries: shown }, { qos: 1 });
  }

  function pointset(partial) {
    const out = {};
    for (const [n, p] of Object.entries(pts)) {
      if (!selected(n)) continue;
      if (typeof p.value === 'number' && !p.writable) p.value = Math.round((p.value + (Math.random() - 0.5)) * 100) / 100;
      out[n] = { present_value: p.value };
    }
    publish(topic('events/pointset'), Object.assign({ version: '1.5.2', timestamp: iso(now()) }, partial ? { partial_update: true } : {}, { points: out }), { qos: 1 });
  }

  function setVS(n, vs, message) {
    state.valueStates[n] = vs === 'applied' || vs === 'updating' ? { value_state: vs } : { value_state: vs, status: { message, category: `pointset.point.${vs}`, timestamp: iso(now()), level: 500 } };
    sendState();
  }

  function onConfig(buf) {
    const entries = [{ message: 'received config', category: 'system.config.receive', timestamp: iso(now()), level: 100 }];
    let cfg;
    try { cfg = JSON.parse(buf.toString()); } catch (e) {
      entries.push({ message: `config parse failed: ${e.message}`, category: 'system.config.parse', timestamp: iso(now()), level: 500 });
      logs(entries);
      return;
    }
    entries.push({ message: 'parsed config', category: 'system.config.parse', timestamp: iso(now()), level: 100 });
    state.lastConfig = cfg.timestamp || state.lastConfig;
    state.minLogLevel = (cfg.system && cfg.system.min_loglevel) || 300;
    const ps = cfg.pointset;
    if (ps) {
      state.selection = ps.points ? Object.keys(ps.points) : [];
      if (ps.sample_rate_sec) state.sampleRate = ps.sample_rate_sec;
      const etagOk = !ps.state_etag || ps.state_etag === etag();
      const expiry = ps.set_value_expiry ? Date.parse(ps.set_value_expiry) : null;
      for (const [n, pc] of Object.entries(ps.points || {})) {
        const p = pts[n];
        if (!pc || pc.set_value === undefined) {
          if (p && p.set !== null) { p.value = p.base; p.set = null; delete state.valueStates[n]; log(`${id}/${n}: relinquished → ${p.value}`); }
          continue;
        }
        if (!etagOk) { setVS(n, 'invalid', `state_etag mismatch (config ${ps.state_etag}, current ${etag()})`); continue; }
        if (!p) { setVS(n, 'invalid', `point ${n} is not present on this device`); continue; }
        if (!p.writable) { setVS(n, 'invalid', 'point is not writable'); continue; }
        if (expiry !== null && expiry <= now()) { setVS(n, 'invalid', 'set_value_expiry is in the past'); continue; }
        setVS(n, 'updating');
        setTimeout(() => {
          if (failWrites) { setVS(n, 'failure', 'simulated write failure'); return; }
          if (p.set === null) p.base = p.value;
          p.set = pc.set_value;
          p.value = pc.set_value;
          p.expiry = expiry;
          setVS(n, 'applied');
          log(`${id}/${n}: set_value ${JSON.stringify(pc.set_value)}${expiry ? ` until ${ps.set_value_expiry}` : ''}`);
          pointset(true);
        }, 300);
      }
      for (const n of Object.keys(state.valueStates)) if (!(ps.points || {})[n]) delete state.valueStates[n];
    }
    entries.push({ message: 'applied config', category: 'system.config.apply', timestamp: iso(now()), level: 300 });
    logs(entries);
    sendState();
  }

  function tick() {
    for (const [n, p] of Object.entries(pts)) {
      if (p.set !== null && p.expiry !== null && p.expiry <= now()) {
        p.value = p.base; p.set = null; p.expiry = null; delete state.valueStates[n];
        log(`${id}/${n}: set_value expired → ${p.value}`);
        sendState();
      }
    }
  }

  return { id, topic, onConfig, pointset, sendState, tick, stateDoc, state, pts };
}

function parsePoints(spec) {
  return spec.split(',').filter(Boolean).map((s) => {
    const [name, units, rw] = s.split(':');
    return { name, units: units || undefined, writable: rw === 'rw', initial: rw === 'rw' ? 0 : undefined };
  });
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 21).map((l) => l.replace(/^ \*\/?\s?/, '')).join('\n') + '\n');
    return;
  }
  const mqtt = require('mqtt');
  const opts = { clientId: `udmi-sim-${process.pid}`, username: o.username, password: o.password, reconnectPeriod: 2000 };
  if (o.ca) opts.ca = fs.readFileSync(o.ca);
  if (o.cert) opts.cert = fs.readFileSync(o.cert);
  if (o.key) opts.key = fs.readFileSync(o.key);
  const client = mqtt.connect(o.url, opts);
  const log = (m) => { if (!o.quiet) process.stdout.write(`${iso()} ${m}\n`); };
  const publish = (t, payload, po) => { client.publish(t, JSON.stringify(payload), po); log(`→ ${t} ${o.quiet ? '' : JSON.stringify(payload).slice(0, 200)}`); };
  const devices = o.devices.map((id) => createDevice({ registry: o.registry, id, points: parsePoints(o.points), publish, failWrites: o.failWrites, log }));
  const timers = new Map();
  const arm = (d) => {
    if (timers.has(d.id)) clearInterval(timers.get(d.id));
    timers.set(d.id, setInterval(() => d.pointset(false), (d.state.sampleRate || o.rate) * 1000));
  };
  client.on('connect', () => {
    log(`connected ${o.url}`);
    for (const d of devices) { client.subscribe(d.topic('config'), { qos: 1 }); d.sendState(); d.pointset(false); arm(d); }
  });
  client.on('message', (t, buf) => {
    const d = devices.find((x) => x.topic('config') === t);
    if (!d) return;
    log(`← ${t} ${buf.toString().slice(0, 300)}`);
    const before = d.state.sampleRate;
    d.onConfig(buf);
    if (d.state.sampleRate !== before) arm(d);
  });
  client.on('error', (e) => log(`error: ${e.message}`));
  setInterval(() => devices.forEach((d) => d.tick()), 1000);
  process.on('SIGINT', () => client.end(true, () => process.exit(0)));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(2); });

module.exports = { createDevice, parsePoints, parseArgs };
