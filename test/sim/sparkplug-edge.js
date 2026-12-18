#!/usr/bin/env node
'use strict';
/**
 * Sparkplug B 3.0 edge node simulator, for testing the sparkplug-b host role
 * (NF as host application), Meridian, or any Sparkplug host.
 *
 *  - registers an NDEATH Will carrying bdSeq, then publishes NBIRTH (seq 0,
 *    bdSeq, Node Control/Rebirth) and one DBIRTH per device (aliases, Double
 *    datatype, current values) on every connect; bdSeq increments per session;
 *  - publishes DDATA by exception (alias-only, a random walk of some metrics)
 *    every --rate ms, seq shared across the node (0..255);
 *  - honors DCMD (by name or alias): the value is applied and reported in a DDATA;
 *  - honors NCMD "Node Control/Rebirth" = true: NBIRTH + DBIRTHs again;
 *  - optional fault injection: --gap-every K skips one seq every K messages;
 *    --stale-will publishes an NDEATH with an old bdSeq after connecting.
 *
 *   node test/sim/sparkplug-edge.js --url mqtt://localhost:1883 --group G --node N \
 *     [--devices 2] [--metrics 5] [--rate 1000] [--compression none|gzip] [--names] \
 *     [--gap-every 0] [--stale-will] [--primary SCADA] [--username u --password p] \
 *     [--ca ca.pem] [--duration 0] [--quiet]
 *
 * The node logic is exported (createEdgeNode) for tests that drive it without a broker.
 */

const fs = require('fs');
const path = require('path');
const codecs = require(path.join(__dirname, '..', '..', 'lib', 'codecs'));

function parseArgs(argv) {
  const o = { url: 'mqtt://localhost:1883', group: 'G', node: 'sim-edge', devices: 2, metrics: 5, rate: 1000, compression: 'none', names: false, gapEvery: 0, staleWill: false, primary: '', duration: 0, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    switch (a) {
      case '--url': o.url = v(); break;
      case '--group': o.group = v(); break;
      case '--node': o.node = v(); break;
      case '--devices': o.devices = Number(v()); break;
      case '--metrics': o.metrics = Number(v()); break;
      case '--rate': o.rate = Number(v()); break;
      case '--compression': o.compression = v(); break;
      case '--names': o.names = true; break;
      case '--gap-every': o.gapEvery = Number(v()); break;
      case '--stale-will': o.staleWill = true; break;
      case '--primary': o.primary = v(); break;
      case '--username': o.username = v(); break;
      case '--password': o.password = v(); break;
      case '--ca': o.ca = v(); break;
      case '--cert': o.cert = v(); break;
      case '--key': o.key = v(); break;
      case '--client-id': o.clientId = v(); break;
      case '--duration': o.duration = Number(v()); break;
      case '--quiet': o.quiet = true; break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/**
 * Sparkplug edge node state machine; transport injected.
 * @param {{group: string, node: string, devices?: number, metrics?: number, names?: boolean,
 *   gapEvery?: number, compression?: string, publish: (topic: string, buf: Buffer, opts: any) => any,
 *   now?: () => number, random?: () => number, log?: Function}} o
 */
function createEdgeNode(o) {
  const codec = codecs.create({ type: 'sparkplug_b', compression: o.compression === 'gzip' ? 'gzip' : 'none' });
  const now = o.now || (() => Date.now());
  const random = o.random || Math.random;
  const log = o.log || (() => {});
  const ns = 'spBv1.0';
  const topic = (type, device) => `${ns}/${o.group}/${type}/${o.node}${device ? `/${device}` : ''}`;
  const devices = [];
  let alias = 1;
  for (let d = 0; d < (o.devices ?? 2); d++) {
    const id = `D${d + 1}`;
    const metrics = [];
    for (let m = 0; m < (o.metrics ?? 5); m++) metrics.push({ name: `M${m + 1}`, alias: alias++, value: Math.round(random() * 1000) / 10 });
    devices.push({ id, metrics });
  }
  let bdSeq = -1;
  let seq = 0;
  let sent = 0;
  const stats = { births: 0, ddata: 0, dcmd: 0, rebirths: 0, gaps: 0 };

  function nextSeq() {
    const s = seq;
    seq = (seq + 1) % 256;
    sent++;
    if (o.gapEvery > 0 && sent % o.gapEvery === 0) {
      seq = (seq + 1) % 256; // skip one
      stats.gaps++;
      log(`injected seq gap after ${s}`);
    }
    return s;
  }

  function send(type, device, tree, opts = {}) {
    return o.publish(topic(type, device), codec.encode(tree, { topic: topic(type, device) }), Object.assign({ qos: 0, retain: false }, opts));
  }

  /** Start a new session: returns the Will to register (before CONNECT). */
  function newSession() {
    bdSeq = (bdSeq + 1) % 256;
    return { topic: topic('NDEATH'), payload: codec.encode({ timestamp: now(), metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: bdSeq }] }, { topic: topic('NDEATH') }), qos: 1, retain: false };
  }

  async function births() {
    seq = 0;
    await send('NBIRTH', null, { timestamp: now(), seq: nextSeq(), metrics: [
      { name: 'bdSeq', datatype: 'UInt64', value: bdSeq },
      { name: 'Node Control/Rebirth', datatype: 'Boolean', value: false },
    ] });
    for (const d of devices) {
      await send('DBIRTH', d.id, { timestamp: now(), seq: nextSeq(), metrics: d.metrics.map((m) => ({ name: m.name, alias: m.alias, datatype: 'Double', value: m.value, timestamp: now(), properties: { engUnit: '°C' } })) });
    }
    stats.births++;
  }

  async function ddata(device, list) {
    if (!list.length) return;
    await send('DDATA', device.id, { timestamp: now(), seq: nextSeq(), metrics: list.map((m) => Object.assign(o.names ? { name: m.name } : {}, { alias: m.alias, datatype: 'Double', value: m.value, timestamp: now() })) });
    stats.ddata++;
  }

  /** One round of report-by-exception: about half the metrics change. */
  async function tick() {
    for (const d of devices) {
      const changed = d.metrics.filter(() => random() < 0.5);
      for (const m of changed) m.value = Math.round((m.value + (random() - 0.5) * 2) * 10) / 10;
      await ddata(d, changed);
    }
  }

  async function onMessage(t, buf) {
    const parts = t.split('/');
    if (parts[0] !== ns || parts[1] !== o.group || parts[3] !== o.node) return;
    let tree;
    try { tree = codecs.create({ type: 'sparkplug_b', compression: 'auto' }).decode(buf, { topic: t }); } catch (e) { log(`bad command payload: ${e.message}`); return; }
    if (parts[2] === 'NCMD') {
      if (tree.metrics.some((m) => m.name === 'Node Control/Rebirth' && m.value === true)) {
        stats.rebirths++;
        log('rebirth requested');
        await births();
      }
    } else if (parts[2] === 'DCMD') {
      const d = devices.find((x) => x.id === parts[4]);
      if (!d) { log(`DCMD for unknown device ${parts[4]}`); return; }
      const changed = [];
      for (const cm of tree.metrics) {
        const m = d.metrics.find((x) => (cm.name && x.name === cm.name) || (cm.alias != null && x.alias === cm.alias));
        if (!m) { log(`DCMD for unknown metric ${cm.name || cm.alias}`); continue; }
        m.value = cm.is_null ? null : Number(cm.value);
        changed.push(m);
        stats.dcmd++;
      }
      log(`DCMD ${d.id}: ${changed.map((m) => `${m.name}=${m.value}`).join(', ')}`);
      await ddata(d, changed);
    }
  }

  /** A stale NDEATH (previous bdSeq), to check the host ignores it. */
  function staleDeath() {
    return send('NDEATH', null, { timestamp: now(), metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: (bdSeq + 255) % 256 }] });
  }

  function death() {
    return send('NDEATH', null, { timestamp: now(), metrics: [{ name: 'bdSeq', datatype: 'UInt64', value: bdSeq }] }, { qos: 1 });
  }

  return {
    newSession, births, tick, onMessage, staleDeath, death, devices, stats,
    subscriptions: () => [`${ns}/${o.group}/NCMD/${o.node}`, `${ns}/${o.group}/DCMD/${o.node}/+`, ...(o.primary ? [`${ns}/STATE/${o.primary}`] : [])],
    get bdSeq() { return bdSeq; },
    get seq() { return seq; },
  };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  const mqtt = require('mqtt');
  const log = (s) => { if (!o.quiet) process.stdout.write(`${new Date().toISOString()} ${s}\n`); };
  let client;
  const node = createEdgeNode(Object.assign({}, o, {
    publish: (t, buf, opts) => new Promise((res, rej) => client.publish(t, buf, opts, (e) => (e ? rej(e) : res()))),
    log,
  }));
  const will = node.newSession();
  client = mqtt.connect(o.url, {
    clientId: o.clientId || `${o.group}-${o.node}-${Math.random().toString(16).slice(2, 8)}`,
    username: o.username, password: o.password,
    ca: o.ca ? fs.readFileSync(o.ca) : undefined, cert: o.cert ? fs.readFileSync(o.cert) : undefined, key: o.key ? fs.readFileSync(o.key) : undefined,
    clean: true, reconnectPeriod: 2000, will,
  });
  let primaryOnline = !o.primary;
  let timer = null;
  let born = false;
  const start = async () => {
    if (!primaryOnline || born) return;
    born = true;
    await node.births();
    log(`NBIRTH bdSeq=${node.bdSeq}, ${node.devices.length} DBIRTH`);
    if (o.staleWill) { await node.staleDeath(); log('published a stale NDEATH'); }
    if (!timer && o.rate > 0) timer = setInterval(() => { if (born) node.tick().catch((e) => log(`publish failed: ${e.message}`)); }, o.rate);
  };
  client.on('connect', () => {
    log(`connected to ${o.url} as ${o.group}/${o.node}`);
    client.subscribe(node.subscriptions(), { qos: 0 }, () => start().catch((e) => log(`birth failed: ${e.message}`)));
  });
  client.on('close', () => {
    if (born) log('disconnected');
    born = false;
    client.options.will = node.newSession(); // the next session's Will carries the next bdSeq
  });
  client.on('message', (t, buf) => {
    if (o.primary && t === `spBv1.0/STATE/${o.primary}`) {
      let st = null;
      try { st = JSON.parse(buf.toString()); } catch (_) { st = { online: /^online$/i.test(buf.toString()) }; }
      const was = primaryOnline;
      primaryOnline = !!st.online;
      log(`primary ${o.primary} ${primaryOnline ? 'online' : 'offline'}`);
      if (primaryOnline && !was) start().catch(() => {});
      if (!primaryOnline && was && born) { born = false; node.death().then(() => client.end(true, () => client.reconnect())); }
      return;
    }
    node.onMessage(t, buf).catch((e) => log(`command failed: ${e.message}`));
  });
  client.on('error', (e) => log(`mqtt error: ${e.message}`));
  const stop = async () => {
    if (timer) clearInterval(timer);
    if (born && client.connected) await node.death().catch(() => {});
    client.end(false, () => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (o.duration > 0) setTimeout(stop, o.duration * 1000);
}

if (require.main === module) main().catch((e) => { process.stderr.write(`${e.message}\n`); process.exit(1); });

module.exports = { createEdgeNode, parseArgs };
