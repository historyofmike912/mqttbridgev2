// The MQTT Mapping workbook (.xlsx) import: lib/mapping/xlsx.js reads the archive with zlib only;
// importXlsx sends each sheet to its table. The workbooks are built here, so the test needs no
// binary fixtures and can reproduce what different writers produce.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import zlib from 'zlib';

const require = createRequire(import.meta.url);
const { readXlsx, LIMITS, columnOf } = require('../../lib/mapping/xlsx');
const { importXlsx } = require('../../lib/mapping');

function crc32(buf) {
  let crc = 0xffffffff;
  for (const b of buf) {
    let c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A zip archive of {name: content}. */
function zip(files, { store = false, flags = 0 } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  const names = Object.keys(files);
  for (const name of names) {
    const data = Buffer.from(files[name]);
    const comp = store ? data : zlib.deflateRawSync(data);
    const nb = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(store ? 0 : 8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    parts.push(lh, nb, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(store ? 0 : 8, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, nb);
    offset += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** An .xlsx with the given sheets ({name, xml body of <sheetData>}) and shared strings. */
function workbook(sheets, { shared = [], prefix = '', zipOpts } = {}) {
  const p = prefix ? `${prefix}:` : '';
  const ns = prefix ? NS.replace('xmlns="', `xmlns:${prefix}="`) : NS;
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0"?><${p}workbook ${ns}><${p}sheets>${sheets.map((s, i) => `<${p}sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</${p}sheets></${p}workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rIdS" Type="${REL}/sharedStrings" Target="/xl/sharedStrings.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><${p}sst ${ns}>${shared.map((t) => `<${p}si>${t}</${p}si>`).join('')}</${p}sst>`,
  };
  sheets.forEach((s, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0"?><${p}worksheet ${ns}><${p}sheetData>${s.xml}</${p}sheetData></${p}worksheet>`; });
  return zip(files, zipOpts);
}

/** A row of plain inline-string cells. */
const row = (r, cells) => `<row r="${r}">${cells.map((c, i) => (c === null ? '' : `<c r="${String.fromCharCode(65 + i)}${r}" t="inlineStr"><is><t>${c}</t></is></c>`)).join('')}</row>`;

afterEach(() => { LIMITS.entryBytes = 32 * 1024 * 1024; });

describe('readXlsx', () => {
  it('reads shared, inline and rich-text strings, numbers, booleans, formulas and sparse cells', () => {
    const buf = workbook([{ name: 'Assets', xml:
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>'
      + '<row r="3"><c r="A3" t="inlineStr"><is><r><t>ahu-</t></r><r><t xml:space="preserve">1 &amp; 2</t></r></is></c>'
      + '<c r="B3"><v>3</v></c><c r="C3" t="b"><v>1</v></c><c r="D3"><f>A1+1</f><v>4.5</v></c><c r="E3" t="e"><v>#N/A</v></c>'
      + '<c r="F3" t="str"><f>"x"&amp;"y"</f><v>xy</v></c></row>' }],
    { shared: ['<t>Device</t>', '<r><t>Pay</t></r><r><t>load Types</t></r><rPh><t>ignored</t></rPh>'] });
    const [s] = readXlsx(buf);
    expect(s.name).toBe('Assets');
    expect(s.rows).toEqual([
      ['Device', '', 'Payload Types', '', '', ''],
      ['', '', '', '', '', ''],
      ['ahu-1 & 2', '3', 'true', '4.5', '', 'xy'],
    ]);
    expect(s.uncached).toBe(0);
  });

  it('accepts namespace-prefixed XML and stored (uncompressed) entries', () => {
    const xml = '<x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>b</x:t></x:is></x:c></x:row>';
    const [s] = readXlsx(workbook([{ name: 'S', xml }], { shared: ['<x:t>a</x:t>'], prefix: 'x', zipOpts: { store: true } }));
    expect(s.rows).toEqual([['a', 'b']]);
  });

  it('counts formulas saved without a value', () => {
    const [s] = readXlsx(workbook([{ name: 'S', xml: '<row r="1"><c r="A1"><f>1+1</f><v></v></c><c r="B1"><f>2+2</f></c><c r="C1"><v>7</v></c></row>' }]));
    expect(s.rows).toEqual([['', '', '7']]);
    expect(s.uncached).toBe(2);
  });

  it('refuses what it cannot read, with a reason', () => {
    expect(() => readXlsx(Buffer.from('device,site\nahu-1,hv\nahu-2,hv\n'))).toThrow(/not a zip/); // a CSV renamed .xlsx
    expect(() => readXlsx(Buffer.from('x'))).toThrow(/too short/);
    const ole = Buffer.alloc(64); ole.writeUInt32LE(0xe011cfd0, 0);
    expect(() => readXlsx(ole)).toThrow(/old \.xls or an encrypted/);
    expect(() => readXlsx(workbook([{ name: 'S', xml: row(1, ['a']) }], { zipOpts: { flags: 1 } }))).toThrow(/encrypted/);
    expect(() => readXlsx(zip({ 'a.txt': 'x' }))).toThrow(/no workbook/);
    LIMITS.entryBytes = 100;
    expect(() => readXlsx(workbook([{ name: 'S', xml: row(1, ['x'.repeat(500)]) }]))).toThrow(/too large/);
  });

  it('column letters', () => {
    expect(['A1', 'Z9', 'AA1', 'BC12', 'x'].map(columnOf)).toEqual([0, 25, 26, 54, 23]);
    expect(columnOf('1')).toBe(-1);
  });
});

describe('importXlsx (the MQTT Mapping workbook)', () => {
  const buf = () => workbook([
    { name: 'Payload &amp; Topic Templates', xml: row(1, ['MQTT Mapping (rev B)']) + row(3, ['Message Type', 'Topic', 'Payload', 'QoS'])
      + row(4, ['events/pointset', 'a/{{ group.device }}', '{"v": 1}', '1']) },
    { name: 'Asset Schedule', xml: row(1, ['Asset ID', 'Site Code', 'Level', 'Payload Types', 'match.device_id'])
      + row(2, ['ahu-1', 'hv', '03', 'metadata, state', '1003001']) + row(3, [null, 'hv']) },
    { name: 'Sheet3', xml: row(1, ['Asset Subtype', 'match.object_id', 'External Name', 'Writable', 'Write Priority'])
      + row(2, ['AHU', 'av.1', 'supply_air_temperature_setpoint', 'RW', '8']) },
    { name: 'Notes', xml: row(1, ['anything', 'else']) },
  ]);

  it('sends each sheet to its table, by name or by headers, skipping a title row', () => {
    const r = importXlsx(buf());
    expect(r.mapping).toEqual({
      templates: [{ messageType: 'events/pointset', topic: 'a/{{ group.device }}', payload: '{"v": 1}', qos: 1 }],
      assets: [{ device: 'ahu-1', site: 'hv', floor: '03', payloadTypes: ['metadata', 'state'], match: { device_id: '1003001' } }, { site: 'hv' }],
      pointTemplates: [{ subtype: 'AHU', match: { object_id: 'av.1' }, name: 'supply_air_temperature_setpoint', writable: true, priority: 8 }],
    });
    expect(r.sheets.map((s) => [s.sheet, s.kind, s.headerRow, s.rows.length])).toEqual([
      ['Payload & Topic Templates', 'templates', 3, 1],
      ['Asset Schedule', 'assets', 1, 2],
      ['Sheet3', 'pointTemplates', 1, 1],
      ['Notes', null, undefined, 0],
    ]);
  });

  it('warns about skipped sheets and bad rows, with the sheet and its own row number', () => {
    const r = importXlsx(buf());
    expect(r.warnings).toEqual([
      'sheet "Asset Schedule": assets: row 3: no device and no match columns',
      expect.stringMatching(/^sheet "Notes": skipped/),
      // across tables: no asset has a subtype, so the AHU point template matches nothing
      expect.stringMatching(/^assets: 2 of 2 asset\(s\) have no subtype/),
      expect.stringMatching(/^point_templates: subtype "AHU" is not the subtype of any asset/),
    ]);
    // and on the sheet they are about, which is what the UI lists
    expect(r.sheets.find((s) => s.sheet === 'Asset Schedule').warnings).toContainEqual(expect.stringMatching(/^sheet "Asset Schedule": assets: 2 of 2/));
    expect(r.sheets.find((s) => s.sheet === 'Sheet3').warnings).toContainEqual(expect.stringMatching(/^sheet "Sheet3": point_templates: subtype "AHU"/));
  });
});
