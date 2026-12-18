import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const M = require('../../lib/mapping');

const ASSETS = `Device,Match equipRef,Sub Type,Site,System,Floor,Room,IFC GUID,Make,Model,Serial No,Payload Types,Custom Col
ahu-1003001,AHU-1003001,AHU,hv,hvac,03,B2-01,ifc://abc,Trane,X1,S-9,pointset;metadata,hello
,,,,,,,,,,,,
`;
const POINTS = `subtype,match.class,External Name,Units Override,Writable,Priority,TTL,TelemetryType,Polarity,writePolicy.lifetime
AHU,supplyAirTemp,supply_air_temperature_sensor,DEGREES_CELSIUS,no,,,Mechanical,normal,
AHU,supplyAirTempSp,supply_air_temperature_setpoint,,yes,10,30m,Mechanical,,30m
`;
const TEMPLATES = `Message Type,Topic Template,Payload Template
pointset,"{site}/{system}/{floor}/{device}/events/pointset",udmi-pointset
`;

describe('mapping CSV', () => {
  it('imports the three tabs with header aliases, coercion and pass-through columns', () => {
    const { mapping, warnings } = M.importMapping({ templates: TEMPLATES, assets: ASSETS, point_templates: POINTS });
    // a pass-through column is kept, with a note that the bridge itself does not use it
    expect(warnings).toEqual([expect.stringMatching(/^assets: column "Custom Col" is not known to the bridge; kept on each row/)]);
    expect(mapping.assets).toEqual([{
      device: 'ahu-1003001', match: { equipRef: 'AHU-1003001' }, subtype: 'AHU', site: 'hv', system: 'hvac', floor: '03', room: 'B2-01',
      guid: 'ifc://abc', make: 'Trane', model: 'X1', serial_no: 'S-9', payloadTypes: ['pointset', 'metadata'], 'Custom Col': 'hello',
    }]);
    expect(mapping.pointTemplates[0]).toEqual({ subtype: 'AHU', match: { class: 'supplyAirTemp' }, name: 'supply_air_temperature_sensor', units: 'DEGREES_CELSIUS', writable: false, telemetryType: 'Mechanical', polarity: 'normal' });
    expect(mapping.pointTemplates[1]).toMatchObject({ writable: true, priority: 10, ttl: '30m', writePolicy: { lifetime: '30m' } });
    expect(mapping.templates).toEqual([{ messageType: 'pointset', topic: '{site}/{system}/{floor}/{device}/events/pointset', payload: 'udmi-pointset' }]);
  });

  it('round-trips through CSV export and the combined workbook', () => {
    const { mapping } = M.importMapping({ templates: TEMPLATES, assets: ASSETS, point_templates: POINTS });
    const files = M.exportMapping(mapping);
    expect(Object.keys(files)).toEqual(['templates.csv', 'assets.csv', 'point_templates.csv']);
    expect(files['assets.csv'].split('\n')[0]).toBe('device,subtype,site,system,floor,room,guid,make,model,serial_no,payloadTypes,match.equipRef,Custom Col');
    const again = M.importMapping({ templates: files['templates.csv'], assets: files['assets.csv'], pointTemplates: files['point_templates.csv'] });
    expect(again.mapping).toEqual(mapping);
    const wb = M.toWorkbook(mapping);
    expect(wb.format).toBe(M.WORKBOOK_FORMAT);
    expect(wb.sheets.point_templates[1]['writePolicy.lifetime']).toBe('30m');
    expect(M.fromWorkbook(JSON.stringify(wb)).mapping).toEqual(mapping);
  });

  it('warns about rows that cannot match anything', () => {
    const { warnings } = M.importMapping({ assets: 'site,floor\nhv,03\n', point_templates: 'name\nfoo\n' });
    expect(warnings).toHaveLength(2);
  });

  // A workbook laid out the way the Electracom spec describes it imports without an error, but
  // nothing in it can match: every reason is now a warning (review M2).
  it('warns about columns it does not know, devices that break topics and point templates that cannot apply', () => {
    const assets = 'Asset Name,Asset ID,Equipment Subtype,Floor\nMTS-1005001,ifc://1yPdsIUiz7kQawggHJmv_R,CO2 Sensor,3\nAHU-1,ahu 1,AHU,3\n';
    const points = 'Asset Subtype,BACnet Object,MQTT Point Name\nCO2 Sensor,AI-1,zone_air_temperature_sensor\nCO2 Sensor,AI-2,zone_air_co2_concentration_sensor\n';
    const { warnings } = M.importMapping({ assets, point_templates: points });
    expect(warnings).toEqual([
      expect.stringMatching(/^assets: column "Equipment Subtype" is not known to the bridge/),
      expect.stringMatching(/^assets: row 2: device "ifc:\/\/1yPdsIUiz7kQawggHJmv_R" contains "\/" \(it adds topic levels\), so it cannot be one MQTT topic level; use a short id/),
      expect.stringMatching(/^assets: row 3: device "ahu 1" contains whitespace/),
      expect.stringMatching(/^point_templates: columns "BACnet Object", "MQTT Point Name" are not known/),
      expect.stringMatching(/^point_templates: rows 2, 3: no external name/),
      expect.stringMatching(/^point_templates: row 2 \(subtype "CO2 Sensor"\) has no match columns, so it matches every point of that subtype and row 3 never matches/),
      expect.stringMatching(/^assets: 2 of 2 asset\(s\) have no subtype/),
      expect.stringMatching(/^point_templates: subtype "CO2 Sensor" is not the subtype of any asset, so its rows match nothing \(no asset has a subtype/),
    ]);
  });

  it('the bridge\'s own export imports without warnings', () => {
    const mapping = {
      assets: [{ device: 'ahu-1003001', subtype: 'AHU', match: { equipRef: 'AHU-1003001' }, site: 'hv', system: 'bms', floor: '03', guid: 'ifc://abc', name: 'AHU-1003001' }],
      pointTemplates: [{ subtype: 'AHU', match: { class: 'sat' }, name: 'supply_air_temperature_sensor' }, { subtype: 'AHU', match: { class: 'sat-sp' }, name: 'supply_air_temperature_setpoint', writable: true }],
    };
    const files = M.exportMapping(mapping);
    expect(M.importMapping({ assets: files['assets.csv'], pointTemplates: files['point_templates.csv'] }).warnings).toEqual([]);
  });

  it('topicLevelProblem names what breaks a topic level', () => {
    expect(M.topicLevelProblem('ahu-1003001')).toBeNull();
    expect(M.topicLevelProblem(3)).toBeNull();
    expect(M.topicLevelProblem('a/b')).toMatch(/"\/"/);
    expect(M.topicLevelProblem('a+b#')).toMatch(/wildcards/);
    expect(M.topicLevelProblem('a\tb')).toMatch(/whitespace/);
  });

  it('rejects non-workbooks', () => {
    expect(() => M.fromWorkbook({})).toThrow(/not a mapping workbook/);
  });
});
