// The Sparkplug simulators (test/sim/sparkplug-*.js) driven without a broker, and the host
// checker run over the app's own edge-role output.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { createEdgeNode } = require('../sim/sparkplug-edge');
const { createHostChecker } = require('../sim/sparkplug-host');
const { Integration } = require('../../lib/engine/integration');
const { RecordingConnection } = require('../../lib/engine/recording-connection');
const { JsonStore } = require('../../lib/engine/store');
const { createManualClock } = require('../../lib/clock');
const { ProtocolRegistry } = require('../../lib/protocol');
const nfFake = require('../../lib/nf/fake');
const codecs = require('../../lib/codecs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function wire(opts = {}) {
  const checker = createHostChecker();
  const node = createEdgeNode(Object.assign({ group: 'G', node: 'N', devices: 2, metrics: 3, random: () => 0.25, publish: (t, buf) => { checker.handle(t, buf); } }, opts));
  return { checker, node };
}

describe('sparkplug simulators', () => {
  it('a well-behaved edge node passes the host checker', async () => {
    const { checker, node } = wire();
    node.newSession();
    await node.births();
    for (let i = 0; i < 300; i++) await node.tick(); // wraps seq past 255
    expect(checker.errors()).toEqual([]);
    expect(checker.counts.NBIRTH).toBe(1);
    expect(checker.counts.DBIRTH).toBe(2);
    expect(checker.counts.DDATA).toBeGreaterThan(255);
  });

  it('seq-gap injection is reported', async () => {
    const { checker, node } = wire({ gapEvery: 5 });
    node.newSession();
    await node.births();
    for (let i = 0; i < 5; i++) await node.tick();
    expect(checker.errors().filter((v) => v.kind === 'seq-gap').length).toBeGreaterThan(0);
  });

  it('a stale NDEATH is reported as ignored; the current one ends the session', async () => {
    const { checker, node } = wire();
    node.newSession();
    node.newSession();
    await node.births();
    await node.staleDeath();
    expect(checker.violations.map((v) => v.kind)).toEqual(['ndeath-stale-bdseq']);
    await node.death();
    expect(checker.nodes.get('G/N').born).toBe(false);
  });

  it('the edge node honors DCMD (by alias) and NCMD rebirth', async () => {
    const enc = codecs.create({ type: 'sparkplug_b' });
    const published = [];
    const node = createEdgeNode({ group: 'G', node: 'N', devices: 1, metrics: 2, publish: (t, buf) => { published.push({ t, tree: codecs.create({ type: 'sparkplug_b' }).decode(buf, { topic: t }) }); } });
    node.newSession();
    await node.births();
    await node.onMessage('spBv1.0/G/DCMD/N/D1', enc.encode({ metrics: [{ alias: 2, datatype: 'Double', value: 42 }] }));
    expect(node.devices[0].metrics[1].value).toBe(42);
    expect(published.at(-1)).toMatchObject({ t: 'spBv1.0/G/DDATA/N/D1', tree: { metrics: [{ alias: 2, value: 42 }] } });
    await node.onMessage('spBv1.0/G/NCMD/N', enc.encode({ metrics: [{ name: 'Node Control/Rebirth', datatype: 'Boolean', value: true }] }));
    expect(published.slice(-2).map((p) => p.t)).toEqual(['spBv1.0/G/NBIRTH/N', 'spBv1.0/G/DBIRTH/N/D1']);
    expect(published.at(-2).tree.seq).toBe(0);
    expect(node.stats).toMatchObject({ dcmd: 1, rebirths: 1 });
  });

  it("the app's sparkplug-b edge role passes the host checker (births, DDATA, rebirth, reconnect, death)", async () => {
    const registry = new ProtocolRegistry({ dirs: [path.join(ROOT, 'protocols')] });
    await registry.load();
    const clock = createManualClock(1728400000000);
    const nf = nfFake.create({ clock });
    const uuids = [];
    for (let d = 0; d < 3; d++) {
      for (let m = 0; m < 4; m++) {
        const uuid = `00000000-0000-4000-8000-0000000000${d}${m}`;
        uuids.push(uuid);
        nf.addPoint({ uuid, name: `dev${d} m${m}`, layer: 'hpl:bacnet:1', attrs: { device_id: `dev${d}` }, value: m * 1.5, writable: true });
      }
    }
    const conn = new RecordingConnection({ clock, connected: false });
    const integ = new Integration({
      config: { id: 'e', name: 'E', role: 'edge', connection: 'c', params: { group_id: 'G', node_id: 'N' }, select: { query: { field: { property: 'device_id', exists: true } } } },
      protocol: registry.get('sparkplug-b'), connection: conn, nf, clock, store: new JsonStore({ file: null, clock }), registry,
    });
    await integ.start();
    await conn.start();
    await settle();
    for (let i = 0; i < 40; i++) {
      nf.emitUpdate(uuids[i % uuids.length], i, clock.now());
      await settle(3);
      clock.advance(200);
      await settle(3);
    }
    conn.emit('message', 'spBv1.0/G/NCMD/N', codecs.create({ type: 'sparkplug_b' }).encode({ metrics: [{ name: 'Node Control/Rebirth', datatype: 'Boolean', value: true }] }), {});
    await settle();
    conn.setState('reconnecting');
    await settle();
    conn.setState('connected');
    await settle();
    nf.emitUpdate(uuids[0], 99, clock.now());
    clock.advance(1000);
    await settle();
    await integ.stop();
    const checker = createHostChecker();
    for (const m of conn.published) checker.handle(m.topic, m.payload);
    expect(checker.errors()).toEqual([]);
    expect(checker.violations).toEqual([]);
    expect(checker.counts.NBIRTH).toBe(3);
    expect(checker.counts.DBIRTH).toBe(9);
    expect(checker.counts.DDATA).toBeGreaterThan(10);
    expect(checker.counts.NDEATH).toBe(1);
  });
});
