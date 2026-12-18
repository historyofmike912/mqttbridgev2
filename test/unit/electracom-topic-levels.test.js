// Topic levels that are not one level (review M3): an asset whose site, system, floor or device
// contains "/", "+", "#" or whitespace. udmi-electracom refuses to render such a topic, with a
// reason, instead of publishing under extra levels that its config can never reach; validate and
// the mapping import warn about the row. Real Integration over the NF fake and a manual clock.
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { ProtocolRegistry } = require('../../lib/protocol');
const { makeIntegration, flush } = require('./engine-helpers.js');
const { mappingWarnings } = require('../../lib/engine/validate');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let def;
beforeAll(async () => {
  const reg = new ProtocolRegistry({ dirs: [path.join(root, 'protocols'), path.join(root, 'protocols/examples')] });
  await reg.load();
  def = reg.get('udmi-electracom');
});

const settle = async () => { await flush(10); };
const LEVEL = /cannot be one MQTT topic level/;

async function mk(asset) {
  const mapping = {
    assets: [
      Object.assign({ match: { equipRef: 'AHU 1' }, site: 'hv', system: 'bms', floor: '3' }, asset),
      { device: 'ahu-2', match: { equipRef: 'AHU 2' }, site: 'hv', system: 'bms', floor: '3' },
    ],
    pointTemplates: [{ match: { name: 'SAT SP' }, name: 'supply_air_temperature_setpoint', writable: true }],
  };
  const r = await makeIntegration(def, { role: 'edge', params: { relinquish_after: '30m' }, mapping });
  r.nf.addPoints([
    { uuid: 'p-1', name: 'SAT SP', layer: 'hpl:bacnet:1', layers: { model: { equipRef: 'AHU 1' } }, units: 'DEGREES_CELSIUS', value: 13, writable: true },
    { uuid: 'p-2', name: 'SAT SP', layer: 'hpl:bacnet:1', layers: { model: { equipRef: 'AHU 2' } }, units: 'DEGREES_CELSIUS', value: 14, writable: true },
  ]);
  await r.integ.exporter.loadSnapshot(await r.integ.exporter.selection());
  // as the integration does after its own snapshot: the scheduler picks up the groups
  for (const b of r.integ.behaviorInstances) if (typeof b.instance.refreshGroups === 'function') await b.instance.refreshGroups();
  return r;
}

describe('udmi-electracom: a topic level with "/", "+", "#" or whitespace', () => {
  it('a device with "/" (an IFC GUID) is not published; the other device still is', async () => {
    const r = await mk({ device: 'ifc://1yPdsIUiz7kQawggHJmv_R' });
    const bad = await r.integ.preview({ route: 'pointset', device: 'ifc://1yPdsIUiz7kQawggHJmv_R' });
    expect(bad.publishes).toEqual([]);
    expect(bad.errors.map((e) => e.message)).toEqual([expect.stringMatching(/^functions\.etopic: topic level "ifc:\/\/1yPdsIUiz7kQawggHJmv_R" contains "\/", "\+", "#" or whitespace, so it cannot be one MQTT topic level; fix the site/)]);
    const good = await r.integ.preview({ route: 'pointset', device: 'ahu-2' });
    expect(good.publishes.map((p) => p.topic)).toEqual(['hv/bms/03/ahu-2/events/pointset']);
    r.clock.advance(11 * 60000); await settle();
    const topics = r.conn.published.map((m) => m.topic);
    expect(topics.some((t) => t.includes('ifc:'))).toBe(false);
    expect(topics).toContain('hv/bms/03/ahu-2/events/pointset');
    // and the Status tab says why
    const st = r.integ.status().exporter.routes.pointset;
    expect(st.errors).toBeGreaterThan(0);
    expect(st.lastError).toMatch(/^ifc:\/\/1yPdsIUiz7kQawggHJmv_R: functions\.etopic: topic level/);
    await r.integ.stop();
  });

  it('a site with a space is refused in the same way', async () => {
    const r = await mk({ device: 'ahu-1', site: 'H V' });
    const pv = await r.integ.preview({ route: 'state', device: 'ahu-1' });
    expect(pv.publishes).toEqual([]);
    expect(pv.errors.map((e) => e.message)).toEqual([expect.stringMatching(/topic level "h v" contains/)]);
    await r.integ.stop();
  });

  it('config on that device\'s topic writes nothing', async () => {
    const r = await mk({ device: 'ahu 1' });
    r.conn.deliver('hv/bms/03/ahu 1/config', JSON.stringify({ timestamp: '2026-06-22T14:00:00.023Z', version: '1.5.2', pointset: { points: { supply_air_temperature_setpoint: { value: 20 } } } }));
    await settle(); r.clock.advance(7000); await settle();
    expect(r.nf.effective('p-1')).toBeNull();
    const pv = await r.integ.preview({ inbound: { topic: 'hv/bms/03/ahu 1/config', payload: { timestamp: '2026-06-22T14:00:00.023Z', pointset: { points: { supply_air_temperature_setpoint: { value: 20 } } } } } });
    expect(pv.writes).toEqual([]);
    expect(JSON.stringify(pv.errors)).toMatch(LEVEL);
    await r.integ.stop();
  });

  it('valid ids are unaffected', async () => {
    const r = await mk({ device: 'ahu-1003001' });
    for (const device of ['ahu-1003001', 'ahu-2']) {
      const pv = await r.integ.preview({ device });
      expect(pv.errors).toEqual([]);
      expect(pv.publishes.map((p) => p.topic)).toContain(`hv/bms/03/${device}/events/pointset`);
    }
    await r.integ.stop();
  });
});

describe('validate: mapping warnings', () => {
  it('names asset values that cannot be a topic level and subtypes that match nothing', () => {
    const w = mappingWarnings({
      assets: [{ device: 'ifc://abc', subtype: 'AHU' }, { device: 'ahu-2', floor: 'Level 3', subtype: 'AHU' }],
      pointTemplates: [{ subtype: 'VAV', match: { class: 'zat' }, name: 'zone_air_temperature_sensor' }],
    });
    expect(w).toEqual([
      expect.stringMatching(/^mapping\.assets\[0\]\.device "ifc:\/\/abc" contains "\/"/),
      expect.stringMatching(/^mapping\.assets\[1\]\.floor "Level 3" contains whitespace/),
      expect.stringMatching(/^point_templates: subtype "VAV" is not the subtype of any asset/),
    ]);
  });

  it('a working mapping has no warnings', () => {
    expect(mappingWarnings({
      assets: [{ device: 'vma-2', subtype: 'VAV', match: { equipRef: 'VMA-2' }, floor: '2' }],
      pointTemplates: [{ subtype: 'VAV', match: { class: 'zone-air-temp-sensor' }, name: 'zone_air_temperature_sensor' }],
    })).toEqual([]);
    expect(mappingWarnings(undefined)).toEqual([]);
  });
});
