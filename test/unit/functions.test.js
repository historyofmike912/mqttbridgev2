import { describe, it, expect } from 'vitest';
import tplModule from '../../lib/template/index.js';
import fnModule from '../../lib/template/functions.js';

const { compileValue } = tplModule;
const f = fnModule.builtins;
const T = 1728400000000; // 2024-10-08T15:06:40.000Z

/** Evaluate a JSONata expression through the template engine. */
const ev = (expr, ctx = {}) => compileValue(`{{ ${expr} }}`).evaluate(ctx);

describe('$ts', () => {
  it('defaults to Z with 3 digits', () => {
    expect(f.ts(T)).toBe('2024-10-08T15:06:40.000Z');
    expect(f.ts(T + 123)).toBe('2024-10-08T15:06:40.123Z');
  });

  it('digits 0..6, truncating', () => {
    const t = T + 123.4567;
    expect(f.ts(t, { digits: 0 })).toBe('2024-10-08T15:06:40Z');
    expect(f.ts(t, { digits: 1 })).toBe('2024-10-08T15:06:40.1Z');
    expect(f.ts(t, { digits: 2 })).toBe('2024-10-08T15:06:40.12Z');
    expect(f.ts(t, { digits: 3 })).toBe('2024-10-08T15:06:40.123Z');
    expect(f.ts(t, { digits: 4 })).toBe('2024-10-08T15:06:40.1234Z');
    expect(f.ts(t, { digits: 5 })).toBe('2024-10-08T15:06:40.12345Z');
    expect(f.ts(t, { digits: 6 })).toBe('2024-10-08T15:06:40.123457Z');
    expect(f.ts(T + 999, { digits: 0 })).toBe('2024-10-08T15:06:40Z');
    expect(f.ts(T + 456, { digits: 4 })).toBe('2024-10-08T15:06:40.4560Z');
    expect(() => f.ts(T, { digits: 7 })).toThrow(/digits/);
    expect(() => f.ts(T, { digits: 1.5 })).toThrow(/digits/);
  });

  it('fixed offsets', () => {
    expect(f.ts(T, { zone: '+01:00' })).toBe('2024-10-08T16:06:40.000+01:00');
    expect(f.ts(T, { zone: '-05:30' })).toBe('2024-10-08T09:36:40.000-05:30');
    expect(f.ts(T, { zone: '+0200' })).toBe('2024-10-08T17:06:40.000+02:00');
    expect(f.ts(T, { zone: '+00:00' })).toBe('2024-10-08T15:06:40.000+00:00');
    expect(f.ts(Date.UTC(2024, 0, 1, 23, 30), { zone: '+01:00', digits: 0 })).toBe('2024-01-02T00:30:00+01:00');
    expect(() => f.ts(T, { zone: '+25:00' })).toThrow();
  });

  it('IANA zones, including DST and half-hour offsets', () => {
    expect(f.ts(T, { zone: 'Europe/London' })).toBe('2024-10-08T16:06:40.000+01:00');
    expect(f.ts(Date.UTC(2024, 0, 15, 12), { zone: 'Europe/London' })).toBe('2024-01-15T12:00:00.000+00:00');
    expect(f.ts(T, { zone: 'America/New_York' })).toBe('2024-10-08T11:06:40.000-04:00');
    expect(f.ts(Date.UTC(2024, 0, 15, 12), { zone: 'America/New_York' })).toBe('2024-01-15T07:00:00.000-05:00');
    expect(f.ts(T, { zone: 'Asia/Kolkata' })).toBe('2024-10-08T20:36:40.000+05:30');
    expect(f.ts(T, { zone: 'Asia/Kathmandu' })).toBe('2024-10-08T20:51:40.000+05:45');
    expect(f.ts(T, { zone: 'UTC' })).toBe('2024-10-08T15:06:40.000+00:00');
    // US spring-forward 2024-03-10 07:00Z: one ms before and at the switch
    const sw = Date.UTC(2024, 2, 10, 7);
    expect(f.ts(sw - 1, { zone: 'America/New_York' })).toBe('2024-03-10T01:59:59.999-05:00');
    expect(f.ts(sw, { zone: 'America/New_York' })).toBe('2024-03-10T03:00:00.000-04:00');
    expect(() => f.ts(T, { zone: 'Mars/Olympus' })).toThrow(/time zone/);
  });

  it('local zone matches the process time zone', () => {
    const off = -new Date(T).getTimezoneOffset();
    const sign = off < 0 ? '-' : '+';
    const a = Math.abs(off);
    const suffix = `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
    const out = f.ts(T, { zone: 'local' });
    expect(out.endsWith(suffix)).toBe(true);
    expect(Date.parse(out)).toBe(T);
  });

  it('accepts ISO and second inputs; a string opts is a zone', () => {
    expect(f.ts('2024-10-08T15:06:40Z')).toBe('2024-10-08T15:06:40.000Z');
    expect(f.ts(1728400000)).toBe('2024-10-08T15:06:40.000Z');
    expect(f.ts(T, '+01:00')).toBe('2024-10-08T16:06:40.000+01:00');
    expect(f.ts(undefined)).toBeUndefined();
    expect(f.ts('garbage')).toBeUndefined();
  });

  it('pre-epoch instants', () => {
    expect(f.ts(Date.UTC(1960, 0, 1) - 1)).toBe('1959-12-31T23:59:59.999Z');
    expect(f.ts(-1)).toBe('1969-12-31T23:59:59.000Z'); // small numbers are epoch seconds
  });

  it('through JSONata with an options object', async () => {
    expect(await ev("$ts(now, {'zone': 'Europe/Paris', 'digits': 0})", { now: T })).toBe('2024-10-08T17:06:40+02:00');
  });
});

describe('$epoch and $parseTime', () => {
  it('$epoch', () => {
    expect(f.epoch(T + 999)).toBe(T + 999);
    expect(f.epoch(T + 999, 'ms')).toBe(T + 999);
    expect(f.epoch(T + 999, 's')).toBe(1728400000);
    expect(f.epoch('2024-10-08T15:06:40.5Z', 's')).toBe(1728400000);
    expect(f.epoch(undefined)).toBeUndefined();
    expect(() => f.epoch(T, 'h')).toThrow();
  });

  it('$parseTime auto-detects seconds vs ms and parses ISO', () => {
    expect(f.parseTime(1728400000)).toBe(T);
    expect(f.parseTime(1728400000.5)).toBe(T + 500);
    expect(f.parseTime(T)).toBe(T);
    expect(f.parseTime('1728400000')).toBe(T);
    expect(f.parseTime(String(T))).toBe(T);
    expect(f.parseTime('2024-10-08T15:06:40.123Z')).toBe(T + 123);
    expect(f.parseTime('2024-10-08T16:06:40+01:00')).toBe(T);
    expect(f.parseTime('2024-10-08T15:06:40.1234Z')).toBeCloseTo(T + 123.4, 6);
    expect(f.parseTime(new Date(T))).toBe(T);
    expect(f.parseTime('not a date')).toBeUndefined();
    expect(f.parseTime(null)).toBeUndefined();
    expect(f.parseTime('')).toBeUndefined();
    expect(f.parseTime(NaN)).toBeUndefined();
    expect(f.parseTime({})).toBeUndefined();
  });

  it('$ts($parseTime(x)) round-trips with 4 digits', () => {
    expect(f.ts(f.parseTime('2024-10-08T15:06:40.1234Z'), { digits: 4 })).toBe('2024-10-08T15:06:40.1234Z');
  });
});

describe('string functions', () => {
  it('$pad', () => {
    expect(f.pad(7, 3)).toBe('007');
    expect(f.pad('3', 2, ' ')).toBe(' 3');
    expect(f.pad(1234, 2)).toBe('1234');
    expect(f.pad(undefined, 2)).toBeUndefined();
  });

  it('$sanitize', () => {
    expect(f.sanitize('a b?c=d"e,f', ' ?="',)).toBe('a_b_c_d_e,f');
    expect(f.sanitize('a b', ' ', '-')).toBe('a-b');
    expect(f.sanitize('a\nb\rc', '\n\r', '')).toBe('abc');
    expect(f.sanitize(undefined, 'x')).toBeUndefined();
  });

  it('$slug, $snake, $camel', () => {
    expect(f.slug('AHU-1 Supply Air °C')).toBe('ahu-1-supply-air-c');
    expect(f.slug('  Café  Déjà ')).toBe('cafe-deja');
    expect(f.snake('Supply Air Temp')).toBe('supply_air_temp');
    expect(f.snake('supplyAirTemp')).toBe('supply_air_temp');
    expect(f.snake('AHU1SupplyAirTemp')).toBe('ahu1_supply_air_temp');
    expect(f.snake('HTTPServer-2')).toBe('http_server_2');
    expect(f.camel('supply air temp')).toBe('supplyAirTemp');
    expect(f.camel('SUPPLY_AIR_TEMP')).toBe('supplyAirTemp');
    expect(f.camel('Zone-Temp sp')).toBe('zoneTempSp');
    expect(f.slug(undefined)).toBeUndefined();
    expect(f.snake(null)).toBeUndefined();
    expect(f.camel(undefined)).toBeUndefined();
  });

  it('$lower, $upper, $trim (JSONata built-in)', async () => {
    expect(f.lower('AbC')).toBe('abc');
    expect(f.upper('AbC')).toBe('ABC');
    expect(f.lower(undefined)).toBeUndefined();
    expect(await ev("$lower('X') & $upper('y') & '|' & $trim('  a  b ') & '|'")).toBe('xY|a b|');
  });
});

describe('uuids', () => {
  const SPB_NS = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
  // Vectors produced with Go: uuid.NewMD5 / uuid.NewSHA1 (github.com/google/uuid v1.6.0)
  const vectors = [
    ['conn/group/node/device/metric', '5ebce6c6-0ec9-3f3c-b8a0-08571dac4571', '69b5b11d-2bed-55ae-9349-0ed05045ba4f'],
    ['mqtt1/G/N/D/AHU-1/SAT', '15757f3d-bcea-3580-93d4-01ba5ae3105f', 'b8609645-00a9-52f5-95a2-8948cca3b232'],
    ['', '077ca528-c21e-3c8e-910b-d51ff34f61aa', '6d508ce8-c3ee-5c94-9818-ddd1062186ec'],
    ['héllo/°C', 'a5b2dc96-d1c0-31fa-b313-ed92d3a88f2b', '8708986c-f8c4-5fae-bcdc-11841bb9928e'],
  ];

  it('$md5uuid matches Go uuid.NewMD5 (sparkplug-consumer namespace)', () => {
    for (const [name, md5] of vectors) expect(f.md5uuid(SPB_NS, name)).toBe(md5);
  });

  it('$uuid5 matches Go uuid.NewSHA1', () => {
    for (const [name, , sha1] of vectors) expect(f.uuid5(SPB_NS, name)).toBe(sha1);
  });

  it('RFC 4122 DNS namespace vectors', () => {
    const DNS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    expect(f.md5uuid(DNS, 'python.org')).toBe('6fa459ea-ee8a-3ca4-894e-db77e160355e');
    expect(f.uuid5(DNS, 'python.org')).toBe('886313e1-3b8a-5372-9b90-0c9aee199e5d');
  });

  it('accepts braces/urn/uppercase namespaces; rejects bad ones', () => {
    expect(f.md5uuid('{F47AC10B-58CC-4372-A567-0E02B2C3D479}', 'conn/group/node/device/metric')).toBe(vectors[0][1]);
    expect(f.md5uuid('urn:uuid:' + SPB_NS, 'conn/group/node/device/metric')).toBe(vectors[0][1]);
    expect(() => f.md5uuid('nope', 'x')).toThrow(/namespace/);
    expect(f.md5uuid(SPB_NS, undefined)).toBeUndefined();
  });

  it('through JSONata', async () => {
    expect(await ev("$md5uuid(ns, t.conn & '/' & t.group & '/' & t.node & '/' & t.device & '/' & m)", {
      ns: SPB_NS, t: { conn: 'conn', group: 'group', node: 'node', device: 'device' }, m: 'metric',
    })).toBe(vectors[0][1]);
  });
});

describe('value functions', () => {
  it('$bool01', () => {
    expect(f.bool01(true)).toBe(1);
    expect(f.bool01(false)).toBe(0);
    expect(f.bool01(1)).toBe(1);
    expect(f.bool01(0)).toBe(0);
    expect(f.bool01(2.5)).toBe(1);
    expect(f.bool01('active')).toBe(1);
    expect(f.bool01('inactive')).toBe(0);
    expect(f.bool01('false')).toBe(0);
    expect(f.bool01('OFF')).toBe(0);
    expect(f.bool01('0')).toBe(0);
    expect(f.bool01('on')).toBe(1);
    expect(f.bool01(true, 'inverted')).toBe(0);
    expect(f.bool01(0, 'inverted')).toBe(1);
    expect(f.bool01(1, 'normal')).toBe(1);
    expect(f.bool01(null)).toBeUndefined();
    expect(f.bool01(undefined, 'inverted')).toBeUndefined();
    expect(() => f.bool01(1, 'sideways')).toThrow(/polarity/);
  });

  it('$num', () => {
    expect(f.num(3.5)).toBe(3.5);
    expect(f.num('42')).toBe(42);
    expect(f.num(' -1.5e2 ')).toBe(-150);
    expect(f.num(true)).toBe(1);
    expect(f.num(false)).toBe(0);
    expect(f.num('abc')).toBeUndefined();
    expect(f.num('abc', 0)).toBe(0);
    expect(f.num('', 7)).toBe(7);
    expect(f.num(null, -1)).toBe(-1);
    expect(f.num(NaN, 0)).toBe(0);
    expect(f.num(Infinity)).toBeUndefined();
    expect(f.num({})).toBeUndefined();
  });

  it('$round', () => {
    expect(f.round(1.005, 2)).toBe(1.01);
    expect(f.round(2.5, 0)).toBe(3);
    expect(f.round(-2.5, 0)).toBe(-3);
    expect(f.round(13.456789, 3)).toBe(13.457);
    expect(f.round(1234.5, -2)).toBe(1200);
    expect(f.round(7)).toBe(7);
    expect(f.round(1e-7, 3)).toBe(0);
    expect(f.round(undefined, 2)).toBeUndefined();
    expect(f.round('x', 2)).toBeUndefined();
    expect(Object.is(f.round(-0.0001, 2), 0)).toBe(true);
  });

  it('$coalesce', () => {
    expect(f.coalesce(undefined, null, '', [], 0, 1)).toBe(0);
    expect(f.coalesce(undefined, 'a')).toBe('a');
    expect(f.coalesce(false, 'a')).toBe(false);
    expect(f.coalesce()).toBeUndefined();
    expect(f.coalesce(null, '')).toBeUndefined();
  });

  it('$coalesce through JSONata with missing paths', async () => {
    expect(await ev("$coalesce(p.attrs.device_id, p.attrs.x, 'dflt')", { p: { attrs: {} } })).toBe('dflt');
  });
});

describe('point functions', () => {
  const p = {
    uuid: 'u', name: 'SAT', layer: 'hpl:bacnet:1', class: 'supplyAirTemp', units: 'DEGREES_CELSIUS',
    attrs: { device_id: '1001', 'model.equipRef': 'AHU-1', 'model.class': 'sat', empty: '' },
    enum: ['Off', 'On', 'Auto'],
  };

  it('$attr', () => {
    expect(f.attr(p, 'device_id')).toBe('1001');
    expect(f.attr(p, 'model.equipRef')).toBe('AHU-1');
    expect(f.attr(p, 'hpl:bacnet:1.device_id')).toBe('1001');
    expect(f.attr(p, 'equipRef')).toBe('AHU-1');
    expect(f.attr(p, 'empty')).toBe('');
    expect(f.attr(p, 'class')).toBe('sat'); // prefixed attrs win over top-level fields
    expect(f.attr({ class: 'supplyAirTemp', attrs: {} }, 'class')).toBe('supplyAirTemp');
    expect(f.attr(p, 'name')).toBe('SAT');
    expect(f.attr(p, 'attrs')).toBeUndefined();
    expect(f.attr(p, 'other.device_id')).toBeUndefined();
    expect(f.attr(p, 'missing')).toBeUndefined();
    expect(f.attr(undefined, 'x')).toBeUndefined();
    expect(f.attr({ layer: 'model', attrs: { equipRef: 'AHU-9' } }, 'model.equipRef')).toBe('AHU-9');
  });

  it('$attr through JSONata, as in export.device', async () => {
    expect(await ev("$coalesce($attr(p, 'device_id'), $attr(p, 'model.equipRef'))", { p })).toBe('1001');
    expect(await ev("$coalesce($attr(p, 'device_id'), $attr(p, 'model.equipRef'))", { p: { attrs: { 'model.equipRef': 'AHU-1' } } })).toBe('AHU-1');
  });

  it('$enumIndex and $enumLabel', () => {
    expect(f.enumIndex(p, 'On')).toBe(1);
    expect(f.enumIndex(p, 'auto')).toBe(2);
    expect(f.enumIndex(p, 'Nope')).toBeUndefined();
    expect(f.enumLabel(p, 2)).toBe('Auto');
    expect(f.enumLabel(p, '0')).toBe('Off');
    expect(f.enumLabel(p, 9)).toBeUndefined();
    const q = { enumeration: { 1: 'Occupied', 2: 'Unoccupied' } };
    expect(f.enumIndex(q, 'Unoccupied')).toBe(2);
    expect(f.enumLabel(q, 1)).toBe('Occupied');
    expect(f.enumLabel({}, 1)).toBeUndefined();
    expect(f.enumIndex(p, undefined)).toBeUndefined();
  });
});

describe('units functions', () => {
  it('$units in every vocabulary', async () => {
    expect(f.units('DEGREES_CELSIUS', 'udmi')).toBe('Degrees-Celsius');
    expect(f.units('DEGREES_CELSIUS', 'dbo')).toBe('degrees_celsius');
    expect(f.units('DEGREES_CELSIUS', 'symbol')).toBe('°C');
    expect(f.units('DEGREES_CELSIUS', 'bacnet')).toBe(62);
    expect(f.units(null, 'udmi')).toBeUndefined();
    expect(await ev("$units(p.units, 'dbo')", { p: { units: 'PARTS_PER_MILLION' } })).toBe('parts_per_million');
  });

  it('$unitsFrom', async () => {
    expect(f.unitsFrom('°C', 'symbol')).toBe('DEGREES_CELSIUS');
    expect(f.unitsFrom('degrees-celsius', 'udmi')).toBe('DEGREES_CELSIUS');
    expect(f.unitsFrom('kilowatt_hours', 'dbo')).toBe('KILOWATT_HOURS');
    expect(f.unitsFrom(62, 'bacnet')).toBe('DEGREES_CELSIUS');
    expect(f.unitsFrom('ppm')).toBe('PARTS_PER_MILLION');
    expect(await ev("$unitsFrom(m.properties.engUnit, 'symbol')", { m: { properties: { engUnit: '%RH' } } })).toBe('PERCENT_RELATIVE_HUMIDITY');
    expect(await ev("$unitsFrom(m.properties.engUnit, 'symbol')", { m: { properties: {} } })).toBeUndefined();
  });
});
