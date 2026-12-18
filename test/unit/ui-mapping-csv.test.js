import { describe, it, expect } from 'vitest';
import { mappingToCsv, csvToMapping, mappingColumns, parseCell, canonicalColumn, guessMappingKind } from '../../static/js/lib/mapping-csv.mjs';

const assets = [
  { device: 'ahu-1003001', match: { equipRef: 'AHU-1003001' }, site: 'hv', floor: '03', guid: 'ifc://x', room: 'B2-01' },
  { device: 'fcu-1', match: { equipRef: 'FCU-1', floor: '3' }, site: 'hv', writePolicy: { priority: 8, lifetime: '30m' }, payloadTypes: ['state', 'config'] },
];

describe('ui mapping csv', () => {
  it('orders columns: leading, match.*, trailing, extra', () => {
    expect(mappingColumns('assets', assets)).toEqual(['device', 'match.equipRef', 'match.floor', 'site', 'floor', 'guid', 'room', 'writePolicy', 'payloadTypes']);
    expect(mappingColumns('pointTemplates', [{ subtype: 'AHU', match: { class: 'sat' }, name: 'n', writable: true, telemetryType: 'Mechanical' }]))
      .toEqual(['subtype', 'match.class', 'name', 'writable', 'telemetryType']);
  });
  it('round-trips assets, keeping leading zeros as strings, nested objects and lists', () => {
    const csv = mappingToCsv('assets', assets);
    // the server's format: nested objects as <object>.<key> columns, lists joined with ;
    expect(csv.split(/\r?\n/)[0]).toBe('device,match.equipRef,match.floor,site,floor,guid,room,writePolicy.priority,writePolicy.lifetime,payloadTypes');
    expect(csv).toContain('state;config');
    const { rows, errors } = csvToMapping('assets', csv);
    expect(errors).toEqual([]);
    expect(rows).toEqual(assets);
    expect(rows[0].floor).toBe('03');
  });
  it('converts cells by column, as the server does', () => {
    expect(parseCell('writable', 'yes')).toBe(true);
    expect(parseCell('writable', 'FALSE')).toBe(false);
    expect(parseCell('writable', 'x')).toBe(true);
    expect(parseCell('writable', 'RO')).toBe(false);
    expect(parseCell('note', 'true')).toBe('true'); // free-form columns stay text
    expect(parseCell('priority', '8')).toBe(8);
    expect(parseCell('writePolicy.priority', '8')).toBe(8);
    expect(parseCell('payloadTypes', 'metadata, state')).toEqual(['metadata', 'state']);
    expect(parseCell('match.device_id', '1')).toBe('1');
    expect(parseCell('payload', '{"a": 1}')).toBe('{"a": 1}'); // template text
    expect(parseCell('floor', '03')).toBe('03');
    expect(parseCell('writePolicy', '{"priority": 8}')).toEqual({ priority: 8 });
    expect(parseCell('x', '{not json')).toBe('{not json');
    expect(parseCell('x', '  ')).toBeUndefined();
  });
  it('reports a missing key column, rows without a key and duplicate devices', () => {
    expect(csvToMapping('assets', 'site\nhv').errors[0].message).toMatch(/device/);
    const r = csvToMapping('assets', 'device,site\na,hv\n,hv\na,x\n');
    expect(r.rows).toHaveLength(3);
    expect(r.errors.map((e) => e.row)).toEqual([3, 4]);
    expect(csvToMapping('pointTemplates', 'subtype,match.class,name,writable\nAHU,sat,supply_air,true\n').rows)
      .toEqual([{ subtype: 'AHU', match: { class: 'sat' }, name: 'supply_air', writable: true }]);
  });
  it('message templates: key column, aliases and round trip', () => {
    const csv = 'Message Type,Topic,Payload,QoS\nevents/pointset,"{{ $etopic(\'telemetry\') }}","{""v"": ""{{ points[0].value }}""}",1\n';
    const r = csvToMapping('templates', csv);
    expect(r.errors).toEqual([]);
    expect(r.columns).toEqual(['messageType', 'topic', 'payload', 'qos']);
    expect(r.rows).toEqual([{ messageType: 'events/pointset', topic: "{{ $etopic('telemetry') }}", payload: '{"v": "{{ points[0].value }}"}', qos: 1 }]);
    expect(csvToMapping('templates', mappingToCsv('templates', r.rows)).rows).toEqual(r.rows);
    expect(csvToMapping('templates', 'topic\nx\n').errors[0].message).toMatch(/messageType/);
    expect(csvToMapping('templates', 'route,topic\nconfig,{site}/{device}/config\n').errors).toEqual([]);
  });
  it('maps customer headers onto the canonical columns', () => {
    expect(canonicalColumn('assets', 'Payload Types')).toBe('payloadTypes');
    expect(canonicalColumn('assets', 'IFC GUID')).toBe('guid');
    expect(canonicalColumn('assets', 'Match: equipRef')).toBe('match.equipRef');
    expect(canonicalColumn('assets', 'custom')).toBe('custom');
    expect(canonicalColumn('pointTemplates', 'External Name')).toBe('name');
    const r = csvToMapping('assets', 'Device ID,Payload Types,IFC GUID\nAHU-1,"metadata, state",ifc://x\n');
    expect(r.rows).toEqual([{ device: 'AHU-1', payloadTypes: ['metadata', 'state'], guid: 'ifc://x' }]);
    expect(canonicalColumn('assets', 'Match equipRef')).toBe('match.equipRef');
  });
  it('guesses the table of a mapping CSV from its file name', () => {
    expect(guessMappingKind('MQTT Mapping - Point Templates.csv')).toBe('pointTemplates');
    expect(guessMappingKind('point_templates.csv')).toBe('pointTemplates');
    expect(guessMappingKind('templates.csv')).toBe('templates');
    expect(guessMappingKind('Payload and Topic Templates.csv')).toBe('templates');
    expect(guessMappingKind('assets.csv')).toBe('assets');
    expect(guessMappingKind('data.csv')).toBe(null);
  });
  it('rejects an empty file and unknown kinds', () => {
    expect(csvToMapping('assets', '').errors[0].message).toMatch(/empty/);
    expect(csvToMapping('nope', 'a\n1').errors[0].message).toMatch(/unknown/);
  });
});
