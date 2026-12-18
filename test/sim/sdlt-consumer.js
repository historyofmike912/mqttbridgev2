#!/usr/bin/env node
'use strict';
/**
 * SDLT consumer simulator: behaves like Microsoft's SDLT client. Connects
 * with MQTT 3.1.1, subscribes {site}/# at QoS 1, and checks every message
 * against the SDLT V2 payload rules:
 *   - JSON, one of the four shapes (a flat array, b site envelope, c per-device
 *     envelope, d per-device with per-tag fields)
 *   - tag names: no space ? = " , \n \r; unique per site (one tag, one source topic)
 *   - Value numeric (no strings, null, NaN); Quality / IsIntegrity 0 or 1
 *   - TelemetryType "Mechanical" | "Electrical"
 *   - EventTime ISO 8601 UTC "Z" with 3 or 4 fractional digits
 *   - every tag seen at least every --max-gap seconds (default 60)
 * Prints violations as they happen and stats every --stats seconds.
 *
 *   node test/sim/sdlt-consumer.js --url mqtts://broker:8883 --site LP_DC \
 *     [--ca ca.pem --cert ms-client.pem --key ms-client.key] [--username u --password p] \
 *     [--max-gap 60] [--stats 30] [--duration 300] [--json] [--insecure]
 *
 * Exit code: 0 when no violations were seen, 1 otherwise (with --duration).
 */

const fs = require('fs');

const FORBIDDEN = [' ', '?', '=', '"', ',', '\n', '\r'];
const TELEMETRY_TYPES = new Set(['Mechanical', 'Electrical']);
const EVENT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,4}Z$/;

function parseArgs(argv) {
  const o = { url: 'mqtt://localhost:1883', site: null, maxGap: 60, stats: 30, duration: 0, json: false, insecure: false, qos: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    switch (a) {
      case '--url': o.url = v(); break;
      case '--site': o.site = v(); break;
      case '--topic': o.topic = v(); break;
      case '--ca': o.ca = v(); break;
      case '--cert': o.cert = v(); break;
      case '--key': o.key = v(); break;
      case '--username': o.username = v(); break;
      case '--password': o.password = v(); break;
      case '--client-id': o.clientId = v(); break;
      case '--servername': o.servername = v(); break;
      case '--max-gap': o.maxGap = Number(v()); break;
      case '--stats': o.stats = Number(v()); break;
      case '--duration': o.duration = Number(v()); break;
      case '--json': o.json = true; break;
      case '--insecure': o.insecure = true; break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/**
 * Normalize one message into datapoints and collect shape-level violations.
 * @param {any} payload parsed JSON
 * @returns {{shape: string|null, points: {tag: string, value: any, eventTime: any, telemetryType: any, quality: any, integrity: any}[], violations: string[]}}
 */
function extract(payload) {
  const violations = [];
  const points = [];
  const dp = (d, env = {}) => ({
    tag: d.Datapoint,
    value: d.Value,
    eventTime: d.EventTime !== undefined ? d.EventTime : env.EventTime,
    telemetryType: d.TelemetryType,
    quality: d.Quality,
    integrity: d.IsIntegrity,
  });
  if (Array.isArray(payload)) {
    for (const d of payload) points.push(dp(d || {}));
    return { shape: 'a', points, violations };
  }
  if (payload && typeof payload === 'object' && Array.isArray(payload.Events)) {
    if (payload.Datacenter === undefined) violations.push('shape b: missing Datacenter');
    for (const d of payload.Events) points.push(dp(d || {}, payload));
    return { shape: 'b', points, violations };
  }
  if (payload && typeof payload === 'object' && payload.payload && Array.isArray(payload.payload.tags)) {
    const p = payload.payload;
    const shape = p.deviceName !== undefined ? 'c' : 'd';
    for (const t of p.tags) {
      const tt = t || {};
      points.push({
        tag: shape === 'c' ? `${p.deviceName}.${tt.name}` : tt.name,
        rawName: tt.name,
        value: tt.value,
        eventTime: tt.timestamp !== undefined ? tt.timestamp : p.timestamp,
        telemetryType: p.telemetryType,
        quality: tt.quality !== undefined ? tt.quality : p.quality,
        integrity: undefined,
      });
    }
    return { shape, points, violations };
  }
  violations.push('unrecognized payload shape (expected array, {Events}, or {payload: {tags}})');
  return { shape: null, points, violations };
}

/** Rules for one datapoint: [[rule, message]]. */
function checkPoint(p) {
  const v = [];
  const name = p.rawName !== undefined ? p.rawName : p.tag;
  if (typeof p.tag !== 'string' || !p.tag) v.push(['tag_name', 'missing tag name']);
  else {
    const bad = FORBIDDEN.filter((c) => String(name).includes(c));
    if (bad.length) v.push(['forbidden_chars', `tag ${JSON.stringify(p.tag)} contains forbidden ${bad.map((c) => JSON.stringify(c)).join(' ')}`]);
  }
  if (typeof p.value !== 'number' || !Number.isFinite(p.value)) v.push(['numeric', `tag ${p.tag}: Value ${JSON.stringify(p.value)} is not a number`]);
  if (!TELEMETRY_TYPES.has(p.telemetryType)) v.push(['telemetry_type', `tag ${p.tag}: TelemetryType ${JSON.stringify(p.telemetryType)} is not Mechanical|Electrical`]);
  if (typeof p.eventTime !== 'string' || !EVENT_TIME.test(p.eventTime)) v.push(['timestamp', `tag ${p.tag}: EventTime ${JSON.stringify(p.eventTime)} is not YYYY-MM-DDTHH:mm:ss.sss[s]Z`]);
  else if (Date.parse(p.eventTime) > Date.now() + 5000) v.push(['timestamp', `tag ${p.tag}: EventTime ${p.eventTime} is in the future`]);
  if (p.quality !== undefined && p.quality !== 0 && p.quality !== 1) v.push(['quality', `tag ${p.tag}: Quality ${JSON.stringify(p.quality)} is not 0|1`]);
  if (p.integrity !== undefined && p.integrity !== 0 && p.integrity !== 1) v.push(['integrity', `tag ${p.tag}: IsIntegrity ${JSON.stringify(p.integrity)} is not 0|1`]);
  return v;
}

/** Stateful checker: uniqueness across topics and the max gap per tag. */
function createChecker({ maxGapMs = 60000, now = () => Date.now() } = {}) {
  const tags = new Map(); // tag -> {topic, lastSeen, count, maxGap, heartbeats}
  const stats = { messages: 0, datapoints: 0, violations: 0, shapes: {}, byRule: {} };
  const count = (rule) => { stats.byRule[rule] = (stats.byRule[rule] || 0) + 1; stats.violations++; };

  function onMessage(topic, buf) {
    const out = [];
    stats.messages++;
    let payload;
    try { payload = JSON.parse(buf.toString('utf8')); } catch (e) { count('json'); return [`${topic}: not JSON (${e.message})`]; }
    const { shape, points, violations } = extract(payload);
    if (shape) stats.shapes[shape] = (stats.shapes[shape] || 0) + 1;
    for (const x of violations) { count('shape'); out.push(`${topic}: ${x}`); }
    const inMsg = new Set();
    const t = now();
    for (const p of points) {
      stats.datapoints++;
      for (const [rule, x] of checkPoint(p)) { count(rule); out.push(`${topic}: ${x}`); }
      if (typeof p.tag !== 'string') continue;
      if (inMsg.has(p.tag)) { count('unique'); out.push(`${topic}: tag ${p.tag} appears twice in one message`); }
      inMsg.add(p.tag);
      const rec = tags.get(p.tag);
      if (rec && rec.topic !== topic) { count('unique'); out.push(`${topic}: tag ${p.tag} is also published on ${rec.topic} (not unique per site)`); }
      if (rec) {
        const gap = t - rec.lastSeen;
        rec.maxGap = Math.max(rec.maxGap, gap);
        rec.lastSeen = t;
        rec.count++;
        if (p.integrity === 1) rec.heartbeats++;
      } else tags.set(p.tag, { topic, lastSeen: t, count: 1, maxGap: 0, heartbeats: p.integrity === 1 ? 1 : 0, gapReported: false });
      tags.get(p.tag).gapReported = false;
    }
    return out;
  }

  /** Tags not seen within maxGap (reported once per lapse). */
  function sweep() {
    const out = [];
    const t = now();
    for (const [tag, r] of tags) {
      if (!r.gapReported && t - r.lastSeen > maxGapMs) {
        r.gapReported = true;
        count('max_gap');
        out.push(`tag ${tag}: not seen for ${Math.round((t - r.lastSeen) / 1000)} s (limit ${maxGapMs / 1000} s)`);
      }
    }
    return out;
  }

  function summary() {
    let worst = 0;
    for (const r of tags.values()) worst = Math.max(worst, r.maxGap);
    return Object.assign({}, stats, { tags: tags.size, worstGapSec: Math.round(worst / 100) / 10, heartbeats: [...tags.values()].reduce((n, r) => n + r.heartbeats, 0) });
  }

  return { onMessage, sweep, summary, tags };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || (!o.site && !o.topic)) {
    process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 22).map((l) => l.replace(/^ \*\/?\s?/, '')).join('\n') + '\n');
    process.exit(o.help ? 0 : 2);
  }
  const mqtt = require('mqtt');
  const topic = o.topic || `${o.site}/#`;
  const opts = {
    protocolVersion: 4, // MQTT 3.1.1, the only version SDLT supports
    clientId: o.clientId || `sdlt-sim-${process.pid}`,
    clean: true,
    username: o.username,
    password: o.password,
    rejectUnauthorized: !o.insecure,
    reconnectPeriod: 2000,
  };
  if (o.ca) opts.ca = fs.readFileSync(o.ca);
  if (o.cert) opts.cert = fs.readFileSync(o.cert);
  if (o.key) opts.key = fs.readFileSync(o.key);
  if (o.servername) opts.servername = o.servername;
  if (o.url.startsWith('mqtts')) opts.minVersion = 'TLSv1.2';
  const checker = createChecker({ maxGapMs: o.maxGap * 1000 });
  const print = (kind, msg) => {
    if (o.json) process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), kind, msg }) + '\n');
    else process.stdout.write(`${new Date().toISOString()} ${kind.padEnd(9)} ${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`);
  };
  const client = mqtt.connect(o.url, opts);
  client.on('connect', () => {
    print('connected', `${o.url} → subscribing ${topic} (qos ${o.qos})`);
    client.subscribe(topic, { qos: o.qos }, (err, granted) => {
      if (err) print('error', `subscribe failed: ${err.message}`);
      else if (granted && granted[0] && granted[0].qos < 1) print('violation', `broker granted QoS ${granted[0].qos} (SDLT needs >= 1)`);
    });
  });
  client.on('error', (e) => print('error', e.message));
  client.on('close', () => print('closed', 'connection closed'));
  client.on('message', (t, buf, packet) => {
    if (packet.qos < 1) print('violation', `${t}: delivered at QoS ${packet.qos}`);
    for (const v of checker.onMessage(t, buf)) print('violation', v);
  });
  const sweep = setInterval(() => { for (const v of checker.sweep()) print('violation', v); }, 1000);
  const statsT = o.stats > 0 ? setInterval(() => print('stats', checker.summary()), o.stats * 1000) : null;
  const finish = () => {
    clearInterval(sweep);
    if (statsT) clearInterval(statsT);
    const s = checker.summary();
    print('summary', s);
    client.end(true, () => process.exit(s.violations ? 1 : 0));
  };
  if (o.duration > 0) setTimeout(finish, o.duration * 1000);
  process.on('SIGINT', finish);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(2); });

module.exports = { extract, checkPoint, createChecker, parseArgs };
