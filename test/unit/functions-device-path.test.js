// $deviceInfo and $relPath (lib/template/functions.js): device properties from point
// attributes, and Niagara-style relative paths (~parent/displayName, tag:<attribute>).
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { builtins } = require('../../lib/template/functions');
const { compileTemplate } = require('../../lib/template');
const { deviceInfo, relPath } = builtins;

// A model-layer point sees its BACnet attributes prefixed with the layer name.
const modelPoint = {
  name: 'SAT',
  layer: 'model',
  parentName: 'AHU 1 folder',
  attrs: {
    equipRef: 'AHU-1',
    siteRef: 'HV',
    floorRef: '3',
    'hpl:bacnet:1.device_prop_vendor_name': 'Senticon Ltd',
    'hpl:bacnet:1.device_prop_model_name': 'N/A',
    'hpl:bacnet:1.device_prop_firmware_revision': '',
    'hpl:bacnet:1.device_prop_application_software_version': '1.4',
    'hpl:bacnet:1.device_prop_object_name': 'NAE-CEDARPARK',
  },
};
const bacnetPoint = { name: 'ai.1', layer: 'hpl:bacnet:1', attrs: { device_prop_vendor_name: 'BACpypes', device_prop_serial_number: 'SN-1', device_prop_object_name: 'NAE-CEDARPARK' } };
const foxPoint = { name: 'Supply Temp', layer: 'hpl:fox:1', attrs: { path: '/Drivers/BacnetNetwork/AHU$201/points/Supply$20Temp', station_name: 'ASIConnect' } };

describe('$deviceInfo', () => {
  it('reads device properties by short name, from any layer', () => {
    expect(deviceInfo(modelPoint, 'make')).toBe('Senticon Ltd');
    expect(deviceInfo(bacnetPoint, 'vendor')).toBe('BACpypes');
    expect(deviceInfo(bacnetPoint, 'serial')).toBe('SN-1');
    expect(deviceInfo(modelPoint, 'name')).toBe('NAE-CEDARPARK');
  });

  it('skips values that are not reported, and falls back between firmware and software version', () => {
    expect(deviceInfo(modelPoint, 'model')).toBeUndefined(); // "N/A"
    expect(deviceInfo(modelPoint, 'firmware')).toBe('1.4'); // firmware_revision empty → application_software_version
    for (const v of ['', ' ', 'N/A', 'n/a', 'NA', 'unknown', 'none', 'not-applicable', '-']) {
      expect(deviceInfo({ attrs: { device_prop_model_name: v } }, 'model'), JSON.stringify(v)).toBeUndefined();
    }
  });

  it('takes the first point that reports the property', () => {
    expect(deviceInfo([{ attrs: {} }, modelPoint, bacnetPoint], 'make')).toBe('Senticon Ltd');
    expect(deviceInfo([modelPoint, bacnetPoint], 'serial')).toBe('SN-1');
    expect(deviceInfo([], 'make')).toBeUndefined();
  });

  it('accepts property names with or without the device_prop_ prefix, and plain attributes', () => {
    expect(deviceInfo(bacnetPoint, 'vendor_name')).toBe('BACpypes');
    expect(deviceInfo(bacnetPoint, 'device_prop_vendor_name')).toBe('BACpypes');
    expect(deviceInfo({ attrs: { serial_label: 'X9' } }, 'serial_label')).toBe('X9');
  });

  it('returns undefined for missing input, so $coalesce falls through', async () => {
    expect(deviceInfo(undefined, 'make')).toBeUndefined();
    expect(deviceInfo(modelPoint, undefined)).toBeUndefined();
    const t = compileTemplate("{{ $coalesce(asset.make, $deviceInfo(points, 'model'), 'not-applicable') }}");
    expect(await t.evaluate({ asset: {}, points: [modelPoint] })).toBe('not-applicable');
  });
});

describe('$relPath', () => {
  it('walks a Niagara component path; names are unescaped', () => {
    expect(relPath(foxPoint, 'displayName')).toBe('Supply Temp');
    expect(relPath(foxPoint, '~parent/displayName')).toBe('points');
    expect(relPath(foxPoint, '~parent/~parent/displayName')).toBe('AHU 1');
    expect(relPath(foxPoint, '~parent/~parent/~parent/~parent/name')).toBe('Drivers');
    expect(relPath(foxPoint, '~parent/~parent/~parent/~parent/~parent/displayName')).toBeUndefined();
  });

  it('uses equipment then site for other points', () => {
    expect(relPath(modelPoint, 'displayName')).toBe('SAT');
    expect(relPath(modelPoint, '~parent/displayName')).toBe('AHU-1');
    expect(relPath(modelPoint, '~parent/~parent/displayName')).toBe('HV');
    expect(relPath(bacnetPoint, '~parent/displayName')).toBe('NAE-CEDARPARK'); // BACnet device name
    expect(relPath({ name: 'x', parentName: 'Plant Room', attrs: {} }, '~parent/displayName')).toBe('Plant Room');
    expect(relPath({ name: 'x', attrs: {} }, '~parent/displayName')).toBeUndefined();
  });

  it('reads semantic tags and attributes with tag:', () => {
    expect(relPath(modelPoint, 'tag:floorRef')).toBe('3');
    expect(relPath(modelPoint, 'tag:model.siteRef')).toBe('HV');
    expect(relPath(foxPoint, 'tag:station_name')).toBe('ASIConnect');
    expect(relPath(modelPoint, 'tag:nope')).toBeUndefined();
  });

  it('rejects specs it does not understand', () => {
    expect(() => relPath(modelPoint, '~parent/name/x')).toThrow(/must end in displayName/);
    expect(() => relPath(modelPoint, 'up/displayName')).toThrow(/only ~parent/);
    expect(relPath(undefined, 'displayName')).toBeUndefined();
  });

  it('is available in templates', async () => {
    const t = compileTemplate("{{ $lowercase($relPath(p, '~parent/~parent/displayName')) }}");
    expect(await t.evaluate({ p: foxPoint })).toBe('ahu 1');
  });
});
