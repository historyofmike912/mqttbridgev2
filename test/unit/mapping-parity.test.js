// The mapping CSV is read in two places: on the server (lib/mapping/csv.js: admin mapping-import,
// the .xlsx import) and in the browser (static/js/lib/mapping-csv.mjs: the integration editor's
// CSV import, export and cell editing). They must agree on every file, or a mapping changes
// meaning depending on where it was imported. This test runs both on the same inputs.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import * as ui from '../../static/js/lib/mapping-csv.mjs';

const require = createRequire(import.meta.url);
const server = require('../../lib/mapping/csv');

const CORPUS = {
  templates: [
    'messageType,topic,payload,qos,retain\nevents/pointset,"{{ $etopic(\'telemetry\') }}","{""ts"": ""{{ now }}""}",1,yes\n',
    'Message Type,Topic Template,Payload Template,QoS,Retain,Notes\nstate,a/{{ group.device }}/state,,0,no,keep\r\nconfig,{site}/{device}/config,,2,,\r\n',
    'route,topic\nconfig,{site}/{device}/config\n',
  ],
  assets: [
    'device,match.equipRef,site,system,floor,room,guid,payloadTypes\nahu-1,AHU-1,hv,bms,03,B2-01,ifc://x,"metadata, state"\n',
    '﻿Asset ID,Asset Name,Asset Subtype,Site Code,Level,Space,IFC GUID,Manufacturer,Serial Number,Firmware Version,Location Site,Payload Types,Match: device_id\n'
      + 'ahu-1003001,AHU-1003001,AHU,hv,3,"Plantroom, B2",ifc://1yPd,Senticon Ltd,SN-1,2.1,GB-LON-HV,metadata;state|config,1003001\n'
      + 'ahu-1003002,,AHU,hv,04,,,,,,,"[""state""]",1003002\n',
    'device,match device_id,writePolicy.priority,writePolicy.lifetime,custom,extra\nvav-1,100099,8,30m,true,"{""a"": 1}"\n,,,,,\n',
  ],
  pointTemplates: [
    'subtype,match.class,name,writable\nAHU,sat-sp,supply_air_temperature_setpoint,true\nAHU,sat,supply_air_temperature_sensor,false\n',
    'Asset Subtype,match.object_id,External Name,Units Override,Writable,Write Priority,TTL,COV Increment,Telemetry Type\n'
      + 'VAV,av.1,zone_air_temperature_setpoint,degrees_celsius,RW,8,30m,0.5,analog\n'
      + 'VAV,ai.2,zone_air_temperature_sensor,,x,,,,\n'
      + 'VAV,bi.3,occupancy_sensor,,ro,not-a-number,,,\n',
  ],
};

const serverRows = (kind, text) => server.parseCsv(text, kind).rows;
const uiRows = (kind, text) => ui.csvToMapping(kind, text).rows;

describe('server and browser mapping CSV', () => {
  it('share the header aliases and the cell rules', () => {
    expect(ui.ALIASES).toEqual(server.FIELDS);
    for (const k of ['BOOLEAN', 'NUMERIC', 'LISTS', 'TEXT']) expect([...ui.CELL_RULES[k]].sort(), k).toEqual([...server.CELL_RULES[k]].sort());
  });

  it('read every file the same way', () => {
    for (const [kind, files] of Object.entries(CORPUS)) {
      files.forEach((text, i) => {
        expect(uiRows(kind, text), `${kind} #${i}`).toEqual(serverRows(kind, text));
      });
    }
  });

  // JSON objects typed into free-form columns are flattened to `<column>.<key>` on export, so their
  // numbers come back as text; the CSV format has no types there (assets #2 has one).
  const LOSSY = new Set(['assets#2']);

  it('read what the other one wrote', () => {
    for (const [kind, files] of Object.entries(CORPUS)) {
      files.forEach((text, i) => {
        if (LOSSY.has(`${kind}#${i}`)) return;
        const rows = serverRows(kind, text);
        expect(serverRows(kind, ui.mappingToCsv(kind, rows)), `browser export of ${kind} #${i}`).toEqual(rows);
        expect(uiRows(kind, server.toCsv(rows, kind)), `server export of ${kind} #${i}`).toEqual(rows);
      });
    }
  });

  it('convert single cells the same way', () => {
    const cells = [['writable', 'Yes'], ['writable', 'RO'], ['writable', 'maybe'], ['retain', '1'], ['priority', '8'], ['priority', 'high'],
      ['qos', '2'], ['payloadTypes', 'metadata; state'], ['payloadTypes', '["a", "b"]'], ['writePolicy', '{"priority": 8}'],
      ['payload', '{"a": 1}'], ['topic', '[x]'], ['floor', '03'], ['note', 'true'], ['custom', '{not json']];
    for (const [key, raw] of cells) expect(ui.parseCell(key, raw), `${key}=${raw}`).toEqual(server.coerceCell(key, raw));
    expect(ui.parseCell('match.device_id', '1')).toBe('1');
  });

  it('guess the table of a file the same way', () => {
    for (const n of ['templates.csv', 'Point Templates.csv', 'MQTT Mapping - Assets.csv', 'payload_topic.csv', 'devices.csv', 'notes.csv'])
      expect(ui.guessMappingKind(n), n).toBe(server.guessMappingKind(n));
  });
});
