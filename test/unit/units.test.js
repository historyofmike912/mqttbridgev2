import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import unitsModule from '../../lib/template/units.js';
import gen from '../../lib/template/tools/gen-units.js';

const { UNITS, lookup, toVocab, fromVocab } = unitsModule;
const PROTO = path.resolve(__dirname, '../../../gobac/src/proto/normalgw/hpl/v1/unit.proto');

describe('units table', () => {
  it('is exhaustive over the NF enum (minus UNITS_UNKNOWN)', () => {
    expect(UNITS.length).toBeGreaterThanOrEqual(269);
    const names = new Set(UNITS.map((u) => u.nf));
    expect(names.size).toBe(UNITS.length);
    expect(names.has('UNITS_UNKNOWN')).toBe(false);
  });

  it.skipIf(!fs.existsSync(PROTO))('matches the gobac proto when available', () => {
    const entries = gen.parseProto(fs.readFileSync(PROTO, 'utf8')).filter(([n]) => n !== 'UNITS_UNKNOWN');
    expect(UNITS.map((u) => [u.nf, u.proto])).toEqual(entries);
  });

  it('every row has a UDMI name; DBO/symbol coverage of the common set', () => {
    for (const u of UNITS) expect(u.udmi).toMatch(/^[A-Z][A-Za-z0-9-]*$/);
    const common = ['DEGREES_CELSIUS', 'DEGREES_FAHRENHEIT', 'PERCENT_RELATIVE_HUMIDITY', 'PARTS_PER_MILLION', 'PARTS_PER_BILLION',
      'MICROGRAMS_PER_CUBIC_METER', 'PASCALS', 'KILOPASCALS', 'INCHES_OF_WATER', 'KILOWATT_HOURS', 'KILOWATTS', 'WATTS', 'VOLTS',
      'AMPERES', 'HERTZ', 'PERCENT', 'CUBIC_FEET_PER_MINUTE', 'LITERS_PER_SECOND', 'CUBIC_METERS_PER_HOUR', 'US_GALLONS_PER_MINUTE',
      'METERS_PER_SECOND', 'FEET_PER_MINUTE', 'REVOLUTIONS_PER_MINUTE', 'SECONDS', 'MINUTES', 'HOURS', 'LUXES', 'NO_UNITS',
      'POUNDS_FORCE_PER_SQUARE_INCH', 'TONS_REFRIGERATION', 'BTUS_PER_HOUR', 'KILOVOLT_AMPERES', 'POWER_FACTOR', 'DEGREES_KELVIN'];
    for (const n of common) {
      const u = lookup(n);
      expect(u, n).not.toBeNull();
      expect(u.dbo, n).toBeTruthy();
      expect(u.symbol, n).not.toBeNull();
    }
  });

  it('BACnet numbers equal proto numbers except SQUARE_METERS', () => {
    for (const u of UNITS) {
      if (u.nf === 'SQUARE_METERS') {
        expect(u.proto).toBe(255);
        expect(u.bacnet).toBe(0);
      } else {
        expect(u.bacnet).toBe(u.proto);
      }
    }
  });
});

describe('UDMI names follow gobac units.go', () => {
  it.each([
    ['DEGREES_CELSIUS', 'Degrees-Celsius'],
    ['DEGREES_FAHRENHEIT', 'Degrees-Fahrenheit'],
    ['DEGREES_KELVIN', 'Degrees-Kelvin'],
    ['NO_UNITS', 'No-units'],
    ['DEGREES_PHASE', 'Degrees-phase'],
    ['KILOWATT_HOURS', 'Kilowatt-hours'],
    ['PERCENT_RELATIVE_HUMIDITY', 'Percent-relative-humidity'],
    ['DELTA_DEGREES_FAHRENHEIT', 'Delta-degrees-Fahrenheit'],
    ['PH', 'Ph'],
  ])('%s -> %s', (nf, udmi) => {
    expect(toVocab(nf, 'udmi')).toBe(udmi);
    expect(fromVocab(udmi, 'udmi')).toBe(nf);
  });

  it('parses liberally (case, - or _)', () => {
    expect(fromVocab('degrees_celsius', 'udmi')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('DEGREES-CELSIUS', 'udmi')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('  Degrees-Celsius ', 'udmi')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('furlongs', 'udmi')).toBeUndefined();
  });

  it('round-trips every unit through UDMI', () => {
    for (const u of UNITS) expect(fromVocab(toVocab(u.nf, 'udmi'), 'udmi')).toBe(u.nf);
  });

  it('gen-units udmiName transform', () => {
    expect(gen.udmiName('DEGREES_CELSIUS')).toBe('Degrees-Celsius');
    expect(gen.udmiName('')).toBe('');
  });
});

describe('toVocab', () => {
  it('dbo, symbol, bacnet, nf, proto', () => {
    expect(toVocab('PERCENT_RELATIVE_HUMIDITY', 'dbo')).toBe('percent_relative_humidity');
    expect(toVocab('PERCENT_RELATIVE_HUMIDITY', 'symbol')).toBe('%RH');
    expect(toVocab('MICROGRAMS_PER_CUBIC_METER', 'dbo')).toBe('micrograms_per_cubic_meter');
    expect(toVocab('MICROGRAMS_PER_CUBIC_METER', 'symbol')).toBe('µg/m³');
    expect(toVocab('KILOWATT_HOURS', 'symbol')).toBe('kWh');
    expect(toVocab('PARTS_PER_MILLION', 'symbol')).toBe('ppm');
    expect(toVocab('DEGREES_KELVIN', 'dbo')).toBe('kelvins');
    expect(toVocab('SQUARE_METERS', 'bacnet')).toBe(0);
    expect(toVocab('SQUARE_METERS', 'proto')).toBe(255);
    expect(toVocab('degrees_celsius', 'nf')).toBe('DEGREES_CELSIUS');
  });

  it('accepts proto numbers and loose names; defaults to udmi', () => {
    expect(toVocab(62)).toBe('Degrees-Celsius');
    expect(toVocab('62', 'dbo')).toBe('degrees_celsius');
    expect(toVocab('degrees-celsius', 'symbol')).toBe('°C');
  });

  it('unknown and unset units give undefined', () => {
    expect(toVocab('UNITS_UNKNOWN', 'udmi')).toBeUndefined();
    expect(toVocab(0, 'udmi')).toBeUndefined();
    expect(toVocab(null, 'udmi')).toBeUndefined();
    expect(toVocab('', 'udmi')).toBeUndefined();
    expect(toVocab('FURLONGS', 'udmi')).toBeUndefined();
    expect(toVocab('CURRENCY1', 'dbo')).toBeUndefined();
  });

  it('rejects unknown vocabularies', () => {
    expect(() => toVocab('VOLTS', 'klingon')).toThrow(/vocabulary/);
    expect(() => fromVocab('V', 'klingon')).toThrow(/vocabulary/);
  });
});

describe('fromVocab', () => {
  it('symbols, canonical and aliases', () => {
    expect(fromVocab('°C', 'symbol')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('degC', 'symbol')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('°F', 'symbol')).toBe('DEGREES_FAHRENHEIT');
    expect(fromVocab('F', 'symbol')).toBe('DEGREES_FAHRENHEIT');
    expect(fromVocab('%', 'symbol')).toBe('PERCENT');
    expect(fromVocab('%RH', 'symbol')).toBe('PERCENT_RELATIVE_HUMIDITY');
    expect(fromVocab('inH2O', 'symbol')).toBe('INCHES_OF_WATER');
    expect(fromVocab('ug/m3', 'symbol')).toBe('MICROGRAMS_PER_CUBIC_METER');
    expect(fromVocab('cfm', 'symbol')).toBe('CUBIC_FEET_PER_MINUTE');
    expect(fromVocab('kvarh', 'symbol')).toBe('KILOVOLT_AMPERE_HOURS_REACTIVE');
  });

  it('symbols are case-sensitive first, then case-insensitive when unambiguous', () => {
    expect(fromVocab('mS', 'symbol')).toBe('MILLISIEMENS');
    expect(fromVocab('ms', 'symbol')).toBe('MILLISECONDS');
    expect(fromVocab('MS', 'symbol')).toBeUndefined(); // ambiguous: ms or mS
    expect(fromVocab('KWH', 'symbol')).toBe('KILOWATT_HOURS');
  });

  it('dbo with preferences for shared names', () => {
    expect(fromVocab('degrees_celsius', 'dbo')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('no_units', 'dbo')).toBe('NO_UNITS');
    expect(fromVocab('degrees_fahrenheit', 'dbo')).toBe('DEGREES_FAHRENHEIT');
    expect(fromVocab('degrees_angle', 'dbo')).toBe('DEGREES_ANGULAR');
    expect(fromVocab('Kilowatt_Hours', 'dbo')).toBe('KILOWATT_HOURS');
  });

  it('bacnet and proto', () => {
    expect(fromVocab(0, 'bacnet')).toBe('SQUARE_METERS');
    expect(fromVocab('255', 'proto')).toBe('SQUARE_METERS');
    expect(fromVocab('62', 'bacnet')).toBe('DEGREES_CELSIUS');
    expect(fromVocab(255, 'bacnet')).toBeUndefined();
    expect(fromVocab('abc', 'bacnet')).toBeUndefined();
  });

  it('without a vocabulary tries nf, udmi, dbo, symbol, bacnet', () => {
    expect(fromVocab('DEGREES_CELSIUS')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('Degrees-Celsius')).toBe('DEGREES_CELSIUS');
    expect(fromVocab('parts_per_billion')).toBe('PARTS_PER_BILLION');
    expect(fromVocab('kPa')).toBe('KILOPASCALS');
    expect(fromVocab(98)).toBe('PERCENT');
    expect(fromVocab('')).toBeUndefined();
    expect(fromVocab(null)).toBeUndefined();
  });

  it('round-trips every unit through each vocabulary it has', () => {
    for (const u of UNITS) {
      expect(fromVocab(u.bacnet, 'bacnet')).toBe(u.nf);
      if (u.symbol) {
        const back = fromVocab(u.symbol, 'symbol');
        // a few symbols are shared (e.g. varh); the preferred owner wins
        expect(lookup(back).symbol).toBe(u.symbol);
      }
      if (u.dbo) expect(lookup(fromVocab(u.dbo, 'dbo')).dbo).toBe(u.dbo);
    }
  });
});
