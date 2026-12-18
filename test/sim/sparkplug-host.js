#!/usr/bin/env node
'use strict';
/**
 * Sparkplug B 3.0 host application simulator / conformance checker, for testing
 * the sparkplug-b edge role (NF as edge node) or any edge node.
 *
 *  - subscribes spBv1.0/<group>/# (all groups with --group +) and decodes every
 *    message (protobuf, gzip auto-detected);
 *  - validates and prints violations:
 *      seq: 0..255, +1 per message per edge node across NBIRTH/DBIRTH/NDATA/DDATA/DDEATH,
 *           NBIRTH starts the sequence;
 *      bdSeq: present (UInt64) in NBIRTH; NDEATH bdSeq must match the NBIRTH's;
 *      births: NBIRTH before DBIRTH/NDATA, DBIRTH before DDATA/DDEATH; NBIRTH has
 *           Node Control/Rebirth; birth metrics carry name, datatype and a value;
 *      aliases: unique per node; data aliases must be defined by a birth;
 *  - with --host-id publishes the retained STATE (Will = offline);
 *  - --rebirth-on-violation sends NCMD Node Control/Rebirth (rate-limited);
 *    --rebirth <node> sends one at start; --dcmd <node>/<device>/<metric>=<value>
 *    (repeatable) sends DCMDs after that device's DBIRTH.
 *
 *   node test/sim/sparkplug-host.js --url mqtt://localhost:1883 [--group G] [--host-id SCADA] \
 *     [--rebirth-on-violation] [--rebirth N] [--dcmd N/D1/M1=21.5] [--print] [--json] \
 *     [--duration 0] [--username u --password p] [--ca ca.pem]
 *
 * The checker is exported (createHostChecker) for tests that drive it without a broker.
 * Exit code: 0 when no violations were seen, 2 otherwise (with --duration).
 */

const fs = require('fs');
const path = require('path');
const codecs = require(path.join(__dirname, '..', '..', 'lib', 'codecs'));

function parseArgs(argv) {
  const o = { url: 'mqtt://localhost:1883', group: '+', hostId: '', rebirthOnViolation: false, rebirth: [], dcmd: [], print: false, json: false, duration: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    switch (a) {
      case '--url': o.url = v(); break;
      case '--group': o.group = v(); break;
      case '--host-id': o.hostId = v(); break;
      case '--rebirth-on-violation': o.rebirthOnViolation = true; break;
      case '--rebirth': o.rebirth.push(v()); break;
      case '--dcmd': o.dcmd.push(v()); break;
      case '--print': o.print = true; break;
      case '--json': o.json = true; break;
      case '--duration': o.duration = Number(v()); break;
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

const SEQ_TYPES = new Set(['NBIRTH', 'DBIRTH', 'NDATA', 'DDATA', 'DDEATH']);

/**
 * Stateful Sparkplug host-side checker.
 * @param {{onViolation?: (v: any) => void, onBirth?: (b: {group, node, device, type, tree}) => void}} [o]
 */
function createHostChecker(o = {}) {
  const decoder = codecs.create({ type: 'sparkplug_b', compression: 'auto' });
  /** @type {Map<string, any>} */
  const nodes = new Map();
  const violations = [];
  const counts = { messages: 0, NBIRTH: 0, DBIRTH: 0, NDATA: 0, DDATA: 0, NDEATH: 0, DDEATH: 0, NCMD: 0, DCMD: 0, STATE: 0 };

  function violation(kind, info, detail) {
    const v = Object.assign({ kind, topic: info.topic, node: info.key }, detail || {});
    violations.push(v);
    if (o.onViolation) o.onViolation(v);
  }

  function nodeOf(info) {
    if (!nodes.has(info.key)) nodes.set(info.key, { born: false, bdSeq: null, expected: null, aliases: new Map(), devices: new Map() });
    return nodes.get(info.key);
  }

  /** @param {string} topic @param {Buffer|object} payload buffer, or an already decoded tree */
  function handle(topic, payload) {
    const parts = topic.split('/');
    if (parts[0] !== 'spBv1.0') return null;
    counts.messages++;
    if (parts[1] === 'STATE') { counts.STATE++; return { type: 'STATE' }; }
    const [, group, type, node, device = ''] = parts;
    const info = { topic, group, type, node, device, key: `${group}/${node}` };
    if (counts[type] !== undefined) counts[type]++;
    let tree = payload;
    if (Buffer.isBuffer(payload)) {
      try { tree = decoder.decode(payload, { topic }); } catch (e) { violation('decode', info, { error: e.message }); return null; }
    }
    if (type === 'NCMD' || type === 'DCMD') return { info, tree };
    const n = nodeOf(info);
    const metrics = tree.metrics || [];

    // ---- seq
    if (SEQ_TYPES.has(type)) {
      const seq = tree.seq;
      if (seq === null || seq === undefined) violation('seq-missing', info, { type });
      else if (!(seq >= 0 && seq <= 255)) violation('seq-range', info, { type, seq });
      else if (type === 'NBIRTH') n.expected = (seq + 1) % 256;
      else if (n.expected !== null) {
        if (seq !== n.expected) violation('seq-gap', info, { type, expected: n.expected, got: seq });
        n.expected = (seq + 1) % 256;
      }
    }

    switch (type) {
      case 'NBIRTH': {
        const bd = metrics.find((m) => m.name === 'bdSeq');
        if (!bd) violation('bdseq-missing', info, { type });
        else if (bd.datatype_name !== 'UInt64') violation('bdseq-datatype', info, { datatype: bd.datatype_name, severity: 'warning' });
        if (!metrics.some((m) => m.name === 'Node Control/Rebirth')) violation('rebirth-metric-missing', info, { severity: 'warning' });
        n.born = true;
        n.bdSeq = bd ? String(bd.value) : null;
        n.aliases = new Map();
        n.devices = new Map();
        checkBirthMetrics(info, n, metrics, '');
        if (o.onBirth) o.onBirth({ group, node, device: '', type, tree });
        break;
      }
      case 'DBIRTH':
        if (!n.born) violation('dbirth-before-nbirth', info);
        n.devices.set(device, true);
        checkBirthMetrics(info, n, metrics, device);
        if (o.onBirth) o.onBirth({ group, node, device, type, tree });
        break;
      case 'NDATA':
      case 'DDATA':
        if (!n.born) violation('data-before-nbirth', info, { type });
        else if (type === 'DDATA' && !n.devices.has(device)) violation('ddata-before-dbirth', info, { device });
        for (const m of metrics) {
          if (m.name) continue;
          if (m.alias === null || m.alias === undefined) violation('metric-unnamed', info, { type });
          else if (!n.aliases.has(String(m.alias))) violation('alias-unknown', info, { alias: m.alias, device });
        }
        break;
      case 'DDEATH':
        if (!n.devices.has(device)) violation('ddeath-unknown-device', info, { device, severity: 'warning' });
        n.devices.delete(device);
        break;
      case 'NDEATH': {
        const bd = metrics.find((m) => m.name === 'bdSeq');
        if (!bd) violation('bdseq-missing', info, { type });
        else if (n.bdSeq !== null && String(bd.value) !== n.bdSeq) {
          violation('ndeath-stale-bdseq', info, { bdSeq: bd.value, current: n.bdSeq, severity: 'info' });
          break; // ignored, as a host must
        }
        n.born = false;
        n.expected = null;
        n.devices = new Map();
        break;
      }
      default:
        break;
    }
    return { info, tree };
  }

  function checkBirthMetrics(info, n, metrics, device) {
    for (const m of metrics) {
      if (!m.name) violation('birth-metric-unnamed', info, { alias: m.alias });
      if (m.datatype === null || m.datatype === undefined) violation('birth-metric-datatype', info, { metric: m.name });
      if (m.name !== 'bdSeq' && m.value === null && !m.is_null) violation('birth-metric-value', info, { metric: m.name, severity: 'warning' });
      if (m.alias === null || m.alias === undefined) continue;
      const a = String(m.alias);
      const prev = n.aliases.get(a);
      if (prev && (prev.name !== m.name || prev.device !== device)) violation('alias-duplicate', info, { alias: m.alias, first: `${prev.device}/${prev.name}`, second: `${device}/${m.name}` });
      n.aliases.set(a, { name: m.name, device });
    }
  }

  return { handle, violations, counts, nodes, errors: () => violations.filter((v) => (v.severity || 'error') === 'error') };
}

/** NCMD rebirth payload. */
function rebirthPayload() {
  return { timestamp: Date.now(), metrics: [{ name: 'Node Control/Rebirth', datatype: 'Boolean', value: true }] };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  const mqtt = require('mqtt');
  const encoder = codecs.create({ type: 'sparkplug_b', compression: 'none' });
  const out = (s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);
  const lastRebirth = new Map();
  const ts = Date.now();
  const stateTopic = o.hostId ? `spBv1.0/STATE/${o.hostId}` : null;
  const client = mqtt.connect(o.url, {
    clientId: `sp-host-${Math.random().toString(16).slice(2, 8)}`,
    username: o.username, password: o.password,
    ca: o.ca ? fs.readFileSync(o.ca) : undefined, cert: o.cert ? fs.readFileSync(o.cert) : undefined, key: o.key ? fs.readFileSync(o.key) : undefined,
    clean: true, reconnectPeriod: 2000,
    will: stateTopic ? { topic: stateTopic, payload: Buffer.from(JSON.stringify({ online: false, timestamp: ts })), qos: 1, retain: true } : undefined,
  });
  const send = (topic, tree) => client.publish(topic, encoder.encode(tree, { topic }), { qos: 0 });
  const rebirth = (groupNode, why) => {
    const now = Date.now();
    if (now - (lastRebirth.get(groupNode) || 0) < 5000) return;
    lastRebirth.set(groupNode, now);
    const [g, n] = groupNode.includes('/') ? groupNode.split('/') : [o.group, groupNode];
    send(`spBv1.0/${g}/NCMD/${n}`, rebirthPayload());
    out(`-> NCMD rebirth ${g}/${n}${why ? ` (${why})` : ''}`);
  };
  const pendingDcmd = o.dcmd.map((s) => {
    const m = /^([^/]+)\/([^/]+)\/(.+)=(.*)$/.exec(s);
    if (!m) throw new Error(`--dcmd expects node/device/metric=value, got ${s}`);
    const raw = m[4];
    const value = raw === 'true' ? true : raw === 'false' ? false : raw === 'null' ? null : Number.isNaN(Number(raw)) ? raw : Number(raw);
    return { node: m[1], device: m[2], metric: m[3], value, sent: false };
  });
  const checker = createHostChecker({
    onViolation: (v) => {
      out(`!! ${v.kind} ${v.topic} ${JSON.stringify(Object.fromEntries(Object.entries(v).filter(([k]) => !['kind', 'topic', 'node'].includes(k))))}`);
      if (o.rebirthOnViolation && (v.severity || 'error') === 'error') rebirth(v.node, v.kind);
    },
    onBirth: (b) => {
      if (b.type !== 'DBIRTH') return;
      for (const d of pendingDcmd) {
        if (d.sent || d.node !== b.node || d.device !== b.device) continue;
        const bm = b.tree.metrics.find((m) => m.name === d.metric);
        d.sent = true;
        send(`spBv1.0/${b.group}/DCMD/${b.node}/${b.device}`, { timestamp: Date.now(), metrics: [{ name: d.metric, datatype: bm ? bm.datatype : undefined, value: d.value, is_null: d.value === null }] });
        out(`-> DCMD ${b.node}/${b.device} ${d.metric}=${d.value}`);
      }
    },
  });
  client.on('connect', () => {
    out(`connected to ${o.url}`);
    const subs = [`spBv1.0/${o.group}/#`];
    if (stateTopic) subs.push(stateTopic);
    client.subscribe(subs, { qos: 0 }, () => {
      if (stateTopic) client.publish(stateTopic, JSON.stringify({ online: true, timestamp: ts }), { qos: 1, retain: true });
      for (const n of o.rebirth) rebirth(n, 'requested');
    });
  });
  client.on('message', (topic, buf) => {
    const r = checker.handle(topic, buf);
    if (!r || !r.info) return;
    if (o.json) out(JSON.stringify({ topic, payload: r.tree }));
    else if (o.print) out(`<- ${topic} seq=${r.tree.seq} metrics=${(r.tree.metrics || []).length}`);
  });
  client.on('error', (e) => out(`mqtt error: ${e.message}`));
  const stop = () => {
    const errs = checker.errors().length;
    out(`messages=${checker.counts.messages} ${Object.entries(checker.counts).filter(([k, v]) => k !== 'messages' && v).map(([k, v]) => `${k}=${v}`).join(' ')} violations=${checker.violations.length} errors=${errs}`);
    const done = () => process.exit(errs ? 2 : 0);
    if (stateTopic && client.connected) client.publish(stateTopic, JSON.stringify({ online: false, timestamp: ts }), { qos: 1, retain: true }, () => client.end(false, done));
    else client.end(false, done);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (o.duration > 0) setTimeout(stop, o.duration * 1000);
}

if (require.main === module) main().catch((e) => { process.stderr.write(`${e.message}\n`); process.exit(1); });

module.exports = { createHostChecker, parseArgs, rebirthPayload };
