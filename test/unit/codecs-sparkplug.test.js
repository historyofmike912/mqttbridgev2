import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import zlib from 'zlib';

const require = createRequire(import.meta.url);
const codecs = require('../../lib/codecs');
const spb = require('../../lib/codecs/sparkplug_b');
const vectors = require('./codecs-sparkplug-go-vectors.json');

const bin = codecs.create({ type: 'sparkplug_b' });
const rt = (metric, codec = bin) => codec.decode(codec.encode({ timestamp: 1, seq: 0, metrics: [metric] })).metrics[0];

describe('sparkplug_b: canonical tree', () => {
  it('matches the §4 example shape exactly', () => {
    const tree = {
      timestamp: 1728400000000,
      seq: 3,
      metrics: [{ name: 'AHU-1/SAT', alias: 11, timestamp: 1728400000000, datatype: 9, value: 13.2, properties: { engUnit: '°C' } }],
    };
    expect(bin.decode(bin.encode(tree))).toEqual({
      timestamp: 1728400000000,
      seq: 3,
      uuid: null,
      body: null,
      metrics: [
        {
          name: 'AHU-1/SAT',
          alias: 11,
          timestamp: 1728400000000,
          datatype: 9,
          datatype_name: 'Float',
          value: 13.2,
          is_null: false,
          is_historical: false,
          is_transient: false,
          properties: { engUnit: '°C' },
        },
      ],
    });
  });

  it('absent fields decode to null / {} ; uuid and body round-trip', () => {
    const t = bin.decode(bin.encode({ uuid: 'u-1', body: Buffer.from('hi').toString('base64'), metrics: [{ alias: 5, datatype: 3, value: 1 }] }));
    expect(t.timestamp).toBeNull();
    expect(t.seq).toBeNull();
    expect(t.uuid).toBe('u-1');
    expect(t.body).toBe('aGk=');
    expect(t.metrics[0]).toMatchObject({ name: null, alias: 5, timestamp: null, properties: {} });
    expect(t.metrics[0]).not.toHaveProperty('metadata');
  });

  it('contentType', () => {
    expect(bin.contentType).toBe('application/x-protobuf');
    expect(codecs.create({ type: 'sparkplug_b', format: 'json' }).contentType).toBe('application/json');
  });
});

describe('sparkplug_b: every datatype', () => {
  const cases = [
    ['Int8', 1, [-128, -1, 0, 127]],
    ['Int16', 2, [-32768, -2, 32767]],
    ['Int32', 3, [-2147483648, -100000, 2147483647]],
    ['Int64', 4, [-9007199254740991, -1, 0, 9007199254740991]],
    ['UInt8', 5, [0, 255]],
    ['UInt16', 6, [0, 65535]],
    ['UInt32', 7, [0, 4294967295]],
    ['UInt64', 8, [0, 9007199254740991]],
    ['Float', 9, [13.2, -0.1, 3.4028235e38, 0]],
    ['Double', 10, [Math.PI, -1e-300, 0]],
    ['Boolean', 11, [true, false]],
    ['String', 12, ['', 'héllo']],
    ['DateTime', 13, [1728400000123, 0]],
    ['Text', 14, ['long text']],
    ['UUID', 15, ['f47ac10b-58cc-4372-a567-0e02b2c3d479']],
    ['Bytes', 17, ['AQID/w==']],
    ['File', 18, ['aGVsbG8=']],
  ];
  for (const [name, code, values] of cases) {
    it(`${name} (${code}) round-trips by code and by name`, () => {
      for (const v of values) {
        const a = rt({ name: 'm', datatype: code, value: v });
        expect(a.datatype).toBe(code);
        expect(a.datatype_name).toBe(name);
        expect(a.value).toEqual(v);
        expect(rt({ name: 'm', datatype: name, value: v }).value).toEqual(v);
        expect(rt({ name: 'm', datatype: name.toLowerCase(), value: v }).value).toEqual(v);
      }
    });
  }

  it('signed ≤32-bit ints use 32-bit two\'s complement in int_value', () => {
    const { Payload } = spb._types();
    for (const [dt, v] of [[1, -5], [2, -300], [3, -100000]]) {
      const msg = Payload.decode(bin.encode({ metrics: [{ name: 'x', datatype: dt, value: v }] }));
      expect(msg.metrics[0].intValue).toBe(v >>> 0);
    }
  });

  it('decodes 8/16-bit two\'s complement from other producers', () => {
    const { Payload } = spb._types();
    const bytes = Payload.encode(
      Payload.fromObject({ metrics: [{ name: 'a', datatype: 1, intValue: 0xff }, { name: 'b', datatype: 2, intValue: 0xfffe }] }),
    ).finish();
    const t = bin.decode(Buffer.from(bytes));
    expect(t.metrics.map((m) => m.value)).toEqual([-1, -2]);
  });

  it('Int64 / UInt64 outside the safe range decode to decimal strings', () => {
    expect(rt({ name: 'a', datatype: 'Int64', value: '-9223372036854775808' }).value).toBe('-9223372036854775808');
    expect(rt({ name: 'a', datatype: 'Int64', value: 9223372036854775807n }).value).toBe('9223372036854775807');
    expect(rt({ name: 'a', datatype: 'UInt64', value: '18446744073709551615' }).value).toBe('18446744073709551615');
    expect(rt({ name: 'a', datatype: 'UInt64', value: '42' }).value).toBe(42);
  });

  it('range and type errors throw E_ENCODE', () => {
    const bad = [
      { datatype: 'Int8', value: 128 },
      { datatype: 'UInt8', value: -1 },
      { datatype: 'UInt64', value: '-1' },
      { datatype: 'Float', value: 'abc' },
      { datatype: 'Boolean', value: 'maybe' },
      { datatype: 'NoSuchType', value: 1 },
      { datatype: 'PropertySet', value: {} },
      { value: { foo: 1 } },
      { value: [1, 'a'] },
    ];
    for (const m of bad) expect(() => bin.encode({ metrics: [{ name: 'x', ...m }] }), JSON.stringify(m)).toThrow(expect.objectContaining({ code: 'E_ENCODE' }));
  });

  it('coerces compatible values', () => {
    expect(rt({ name: 'a', datatype: 'Float', value: '1.5' }).value).toBe(1.5);
    expect(rt({ name: 'a', datatype: 'Boolean', value: 1 }).value).toBe(true);
    expect(rt({ name: 'a', datatype: 'Boolean', value: 'false' }).value).toBe(false);
    expect(rt({ name: 'a', datatype: 'Int32', value: 12.6 }).value).toBe(13);
    expect(rt({ name: 'a', datatype: 'String', value: 5 }).value).toBe('5');
    expect(rt({ name: 'a', datatype: 'DateTime', value: '2024-10-08T15:06:40.000Z' }).value).toBe(1728400000000);
    expect(rt({ name: 'a', datatype: 'Bytes', value: Buffer.from([9]) }).value).toBe('CQ==');
    expect(rt({ name: 'a', datatype: 'Double', value: NaN }).value).toBeNaN();
  });

  it('arrays (Sparkplug 3.0 types 22–34)', () => {
    const arrays = [
      ['Int8Array', [-128, 0, 127]],
      ['Int16Array', [-32768, 32767]],
      ['Int32Array', [-2147483648, 2147483647]],
      ['Int64Array', [-1, '9223372036854775807']],
      ['UInt8Array', [0, 255]],
      ['UInt16Array', [65535]],
      ['UInt32Array', [4294967295]],
      ['UInt64Array', ['18446744073709551615', 1]],
      ['FloatArray', [1.5, 13.2]],
      ['DoubleArray', [Math.PI, -2]],
      ['BooleanArray', [true, false, true, true, false, false, false, false, true]],
      ['StringArray', ['a', '', 'héllo']],
      ['DateTimeArray', [1728400000000, 0]],
    ];
    for (const [name, v] of arrays) {
      const m = rt({ name: 'a', datatype: name, value: v });
      expect(m.datatype_name).toBe(name);
      expect(m.value, name).toEqual(v);
    }
  });

  it('BooleanArray matches the spec byte layout', () => {
    const { Payload } = spb._types();
    const v = [false, false, true, true, false, true, false, false, true, true, false, true];
    const msg = Payload.decode(bin.encode({ metrics: [{ name: 'a', datatype: 'BooleanArray', value: v }] }));
    expect(Buffer.from(msg.metrics[0].bytesValue).toString('hex')).toBe('0c00000034d0');
  });

  it('DataSet as nested JSON, types by code or name, rows as arrays or objects', () => {
    const v = { columns: ['n', 's', 'f', 'b', 'l'], types: ['Int32', 12, 'Float', 'Boolean', 'Int64'], rows: [[-1, 'x', 1.5, true, '-9223372036854775808'], [2, null, 0, false, 3]] };
    expect(rt({ name: 'ds', datatype: 'DataSet', value: v }).value).toEqual({
      num_of_columns: 5,
      columns: v.columns,
      types: [3, 12, 9, 11, 4],
      rows: [[-1, 'x', 1.5, true, '-9223372036854775808'], [2, null, 0, false, 3]],
    });
    const inferred = rt({ name: 'ds', value: { rows: [{ a: 1, b: 'q' }, { a: 2, b: 'r' }] } });
    expect(inferred.datatype).toBe(16);
    expect(inferred.value).toMatchObject({ columns: ['a', 'b'], types: [4, 12], rows: [[1, 'q'], [2, 'r']] });
  });

  it('Template as nested JSON with metrics and parameters', () => {
    const v = {
      version: 'v1',
      template_ref: 'AHU',
      is_definition: false,
      metrics: [{ name: 'sat', datatype: 'Float', value: 12.5 }],
      parameters: [{ name: 'p', type: 'Int16', value: -3 }, { name: 'q', value: 'str' }],
    };
    const m = rt({ name: 't', value: v });
    expect(m.datatype_name).toBe('Template');
    expect(m.value).toMatchObject({
      version: 'v1',
      template_ref: 'AHU',
      is_definition: false,
      metrics: [{ name: 'sat', datatype: 9, value: 12.5 }],
      parameters: [{ name: 'p', type: 2, type_name: 'Int16', value: -3 }, { name: 'q', type: 12, value: 'str' }],
    });
  });

  it('properties: scalars, null, PropertySet and PropertySetList decode to plain objects', () => {
    const props = { engUnit: '°C', readOnly: true, scale: 0.5, n: -7, none: null, nested: { a: 1, b: { c: 'x' } }, list: [{ k: 1 }, { k: 2 }] };
    const m = rt({ name: 'p', datatype: 'Float', value: 1, properties: props });
    expect(m.properties).toEqual(props);
    const { Payload } = spb._types();
    const msg = Payload.decode(bin.encode({ metrics: [{ name: 'p', value: 1, properties: props }] }));
    const types = Object.fromEntries(msg.metrics[0].properties.keys.map((k, i) => [k, msg.metrics[0].properties.values[i].type]));
    expect(types).toEqual({ engUnit: 12, readOnly: 11, scale: 10, n: 4, none: 12, nested: 20, list: 21 });
  });

  it('metadata, is_historical, is_transient, is_null', () => {
    const m = rt({ name: 'f', datatype: 'File', value: 'AA==', is_historical: true, is_transient: true, metadata: { content_type: 'text/plain', size: 1, file_name: 'a.txt', is_multi_part: false } });
    expect(m).toMatchObject({ is_historical: true, is_transient: true, metadata: { content_type: 'text/plain', size: 1, file_name: 'a.txt', is_multi_part: false } });
    const n = rt({ name: 'n', datatype: 'Double', value: null });
    expect(n).toMatchObject({ is_null: true, value: null, datatype: 10 });
    const u = rt({ name: 'n', datatype: 'Double' });
    expect(u.is_null).toBe(true);
    const nodt = rt({ name: 'n', value: null });
    expect(nodt).toMatchObject({ is_null: true, datatype: null });
  });
});

describe('sparkplug_b: datatype inference on encode', () => {
  it('follows §4', () => {
    expect(rt({ name: 'a', value: true }).datatype).toBe(11);
    expect(rt({ name: 'a', value: 5 }).datatype).toBe(4);
    expect(rt({ name: 'a', value: 5.5 }).datatype).toBe(10);
    expect(rt({ name: 'a', value: 's' }).datatype).toBe(12);
    expect(rt({ name: 'a', value: 5n }).datatype).toBe(4);
    expect(rt({ name: 'a', value: Buffer.from('x') }).datatype).toBe(17);
    expect(rt({ name: 'a', value: [1, 2] }).datatype).toBe(25);
    expect(rt({ name: 'a', value: [1.5] }).datatype).toBe(31);
    expect(rt({ name: 'a', value: ['x'] }).datatype).toBe(33);
    expect(rt({ name: 'a', value: [true] }).datatype).toBe(32);
  });
  it('resolveDatatype', () => {
    expect(spb.resolveDatatype('float')).toBe(9);
    expect(spb.resolveDatatype('9')).toBe(9);
    expect(spb.resolveDatatype(19)).toBe(19);
    expect(spb.resolveDatatype(null)).toBeNull();
    expect(() => spb.resolveDatatype('nope')).toThrow();
  });
});

describe('sparkplug_b: compression', () => {
  const tree = { timestamp: 5, seq: 1, metrics: [{ name: 'a', value: 1 }] };
  it('gzip compresses on encode and requires gzip on decode', () => {
    const gz = codecs.create({ type: 'sparkplug_b', compression: 'gzip' });
    const b = gz.encode(tree);
    expect(b[0]).toBe(0x1f);
    expect(b[1]).toBe(0x8b);
    expect(gz.decode(b).metrics[0].value).toBe(1);
    expect(() => gz.decode(bin.encode(tree))).toThrow(/gzip/);
  });
  it('auto detects gzip on decode and does not compress on encode', () => {
    const auto = codecs.create({ type: 'sparkplug_b', compression: 'auto' });
    expect(auto.decode(zlib.gzipSync(bin.encode(tree))).seq).toBe(1);
    expect(auto.decode(bin.encode(tree)).seq).toBe(1);
    expect(auto.encode(tree)).toEqual(bin.encode(tree));
  });
  it('none does not gunzip', () => {
    expect(() => bin.decode(zlib.gzipSync(bin.encode(tree)))).toThrow(expect.objectContaining({ code: 'E_DECODE' }));
  });
  it('unwraps the Tahu SPBV1.0_COMPRESSED envelope (DEFLATE and GZIP)', () => {
    const auto = codecs.create({ type: 'sparkplug_b', compression: 'auto' });
    const inner = bin.encode(tree);
    for (const [alg, fn] of [['DEFLATE', zlib.deflateSync], ['GZIP', zlib.gzipSync]]) {
      const env = bin.encode({ uuid: 'SPBV1.0_COMPRESSED', body: fn(inner).toString('base64'), metrics: [{ name: 'algorithm', value: alg }] });
      expect(auto.decode(env)).toMatchObject({ timestamp: 5, seq: 1, metrics: [{ name: 'a', value: 1 }] });
    }
  });
});

describe('sparkplug_b: protojson format (NF legacy SPARKPLUG_PAYLOAD_FORMAT=json)', () => {
  const js = codecs.create({ type: 'sparkplug_b', format: 'json' });
  it('encodes camelCase protojson with 64-bit ints as strings', () => {
    const out = JSON.parse(js.encode({ timestamp: 1728400000000, seq: 2, metrics: [{ name: 'a', alias: 3, datatype: 'Int8', value: -5 }, { name: 'b', value: Buffer.from([1]) }] }).toString());
    expect(out).toEqual({
      timestamp: '1728400000000',
      seq: '2',
      metrics: [
        { name: 'a', alias: '3', datatype: 1, intValue: 4294967291 },
        { name: 'b', datatype: 17, bytesValue: 'AQ==' },
      ],
    });
  });
  it('decodes snake_case and camelCase field names, NaN strings', () => {
    const t = js.decode(Buffer.from(JSON.stringify({ timestamp: '7', metrics: [{ name: 'x', datatype: 10, double_value: 'NaN' }, { name: 'y', datatype: 9, floatValue: 1.5, is_historical: true }] })));
    expect(t.timestamp).toBe(7);
    expect(t.metrics[0].value).toBeNaN();
    expect(t.metrics[1]).toMatchObject({ value: 1.5, is_historical: true });
  });
  it('json+gzip', () => {
    const c = codecs.create({ type: 'sparkplug_b', format: 'json', compression: 'gzip' });
    const b = c.encode({ metrics: [{ name: 'a', value: 1 }] });
    expect(JSON.parse(zlib.gunzipSync(b).toString()).metrics[0].longValue).toBe('1');
    expect(c.decode(b).metrics[0].value).toBe(1);
  });
  it('rejects invalid JSON with E_DECODE', () => {
    expect(() => js.decode('nope')).toThrow(expect.objectContaining({ code: 'E_DECODE' }));
  });
});

describe('sparkplug_b: cross-check with NF Go encoder vectors', () => {
  const expected = [
    ['AHU-1/SAT', 9, 13.2],
    ['i8', 1, -5],
    ['u32', 7, 4000000000],
    ['i64', 4, -1234567890123],
    ['u64', 8, '18446744073709551615'],
    ['dbl', 10, 21.5],
    ['bool', 11, true],
    ['str', 12, 'hello'],
    ['dt', 13, 1728400000123],
    ['bytes', 17, 'AQID/w=='],
    ['null', 9, null],
    [null, 3, -100000],
    ['bdSeq', 8, 7],
  ];
  const check = (t) => {
    expect(t.timestamp).toBe(1728400000000);
    expect(t.seq).toBe(3);
    expect(t.metrics.map((m) => [m.name, m.datatype, m.value])).toEqual(expected);
    expect(t.metrics[0]).toMatchObject({ alias: 11, timestamp: 1728400000000, properties: { engUnit: 'degC' } });
    expect(t.metrics[10].is_null).toBe(true);
    expect(t.metrics[11]).toMatchObject({ alias: 12, is_historical: true });
  };

  it('decodes Go proto.Marshal bytes', () => {
    check(bin.decode(Buffer.from(vectors.proto_hex, 'hex')));
  });

  it('re-encodes to byte-identical protobuf', () => {
    const t = bin.decode(Buffer.from(vectors.proto_hex, 'hex'));
    expect(bin.encode(t).toString('hex')).toBe(vectors.proto_hex);
  });

  it('decodes Go protojson.Marshal output and re-encodes the same JSON', () => {
    const js = codecs.create({ type: 'sparkplug_b', format: 'json' });
    const t = js.decode(Buffer.from(vectors.json));
    check(t);
    expect(JSON.parse(js.encode(t).toString())).toEqual(JSON.parse(vectors.json));
  });
});

describe('sparkplug_b: STATE topics are JSON', () => {
  it('decodes and encodes JSON / text on spBv1.0/STATE/...', () => {
    expect(bin.decode(Buffer.from('{"online":true,"timestamp":5}'), { topic: 'spBv1.0/STATE/host1' })).toEqual({ online: true, timestamp: 5 });
    expect(bin.decode(Buffer.from('ONLINE'), { topic: 'spBv1.0/STATE/host1' })).toBe('ONLINE');
    expect(bin.encode({ online: false }, { topic: 'spBv1.0/STATE/h' }).toString()).toBe('{"online":false}');
  });
  it('garbage protobuf throws E_DECODE', () => {
    expect(() => bin.decode(Buffer.from([0xff, 0xff, 0xff]))).toThrow(expect.objectContaining({ code: 'E_DECODE' }));
  });
});
