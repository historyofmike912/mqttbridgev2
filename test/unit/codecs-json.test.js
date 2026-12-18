import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const codecs = require('../../lib/codecs');

const enc = (c, t) => c.encode(t).toString('utf8');

describe('codecs.create', () => {
  it('rejects unknown types and options', () => {
    expect(() => codecs.create({ type: 'xml' })).toThrow(/unknown codec/);
    expect(() => codecs.create({ type: 'json', nan: 'zero' })).toThrow(/nan policy/);
    expect(() => codecs.create({ type: 'json', numbers: 'big' })).toThrow(/numbers policy/);
    expect(() => codecs.create({ type: 'sparkplug_b', compression: 'lz4' })).toThrow(/compression/);
    expect(codecs.listTypes()).toEqual(['json', 'text', 'raw', 'sparkplug_b']);
  });
});

describe('json codec', () => {
  it('round-trips and sets contentType', () => {
    const c = codecs.create({ type: 'json' });
    expect(c.contentType).toBe('application/json');
    const t = { a: 1, b: [true, null, 'x'], c: { d: 1.5 } };
    expect(c.decode(c.encode(t))).toEqual(t);
  });

  it('nan: drop removes keys and elements (default)', () => {
    const c = codecs.create({ type: 'json' });
    expect(enc(c, { a: NaN, b: 1, c: [1, Infinity, 2] })).toBe('{"b":1,"c":[1,2]}');
  });

  it('nan: null writes null', () => {
    const c = codecs.create({ type: 'json', nan: 'null' });
    expect(enc(c, { a: NaN, c: [-Infinity] })).toBe('{"a":null,"c":[null]}');
  });

  it('nan: error throws E_ENCODE with the path', () => {
    const c = codecs.create({ type: 'json', nan: 'error' });
    expect(() => c.encode({ x: { y: NaN } })).toThrow(/\$\.x\.y/);
    try {
      c.encode({ x: NaN });
    } catch (e) {
      expect(e.code).toBe('E_ENCODE');
    }
  });

  it('accepts non-standard NaN tokens on decode, per policy', () => {
    const text = '{"a": NaN, "b": "NaN", "c": [1, -Infinity], "d": Infinity}';
    expect(codecs.create({ type: 'json' }).decode(text)).toEqual({ b: 'NaN', c: [1] });
    expect(codecs.create({ type: 'json', nan: 'null' }).decode(text)).toEqual({ a: null, b: 'NaN', c: [1, null], d: null });
    expect(() => codecs.create({ type: 'json', nan: 'error' }).decode(text)).toThrow(/NaN/);
  });

  it('numbers: safe keeps big integers as strings and writes BigInt bare', () => {
    const c = codecs.create({ type: 'json', numbers: 'safe' });
    expect(c.decode('{"a": 18446744073709551615, "b": 12, "c": 1.5e300, "s": "18446744073709551615"}')).toEqual({
      a: '18446744073709551615',
      b: 12,
      c: 1.5e300,
      s: '18446744073709551615',
    });
    expect(enc(c, { a: 18446744073709551615n, b: { $number: '123456789012345678901' } })).toBe('{"a":18446744073709551615,"b":123456789012345678901}');
    expect(codecs.create({ type: 'json' }).decode('{"a": 18446744073709551615}').a).toBe(18446744073709552000);
  });

  it('throws E_DECODE on bad or empty JSON, strips BOM', () => {
    const c = codecs.create({ type: 'json' });
    expect(() => c.decode('{')).toThrow(expect.objectContaining({ code: 'E_DECODE' }));
    expect(() => c.decode('')).toThrow(/empty/);
    expect(c.decode('﻿{"a":1}')).toEqual({ a: 1 });
  });

  it('pretty and Buffers/Dates', () => {
    const c = codecs.create({ type: 'json', pretty: 2 });
    expect(enc(c, { a: 1 })).toBe('{\n  "a": 1\n}');
    const d = codecs.create({ type: 'json' });
    expect(enc(d, { b: Buffer.from([1, 2]), t: new Date(0), u: undefined })).toBe('{"b":"AQI=","t":"1970-01-01T00:00:00.000Z"}');
  });
});

describe('text codec', () => {
  it('decodes to a string and encodes values', () => {
    const c = codecs.create({ type: 'text' });
    expect(c.contentType).toBe('text/plain');
    expect(c.decode(Buffer.from('héllo'))).toBe('héllo');
    expect(enc(c, 'x')).toBe('x');
    expect(enc(c, 42)).toBe('42');
    expect(enc(c, null)).toBe('');
    expect(enc(c, { a: 1 })).toBe('{"a":1}');
  });
  it('honours encoding', () => {
    const c = codecs.create({ type: 'text', encoding: 'latin1' });
    expect(c.encode('é')).toEqual(Buffer.from([0xe9]));
    expect(c.decode(Buffer.from([0xe9]))).toBe('é');
    expect(() => codecs.create({ type: 'text', encoding: 'ebcdic' })).toThrow();
  });
});

describe('raw codec', () => {
  it('round-trips {base64}', () => {
    const c = codecs.create({ type: 'raw' });
    const t = c.decode(Buffer.from([0, 1, 255]));
    expect(t).toEqual({ base64: 'AAH/' });
    expect(c.encode(t)).toEqual(Buffer.from([0, 1, 255]));
  });
  it('encodes hex, strings, buffers; rejects junk', () => {
    const c = codecs.create({ type: 'raw' });
    expect(c.encode({ hex: '00 ff' })).toEqual(Buffer.from([0, 255]));
    expect(c.encode('ab')).toEqual(Buffer.from('ab'));
    expect(c.encode(Buffer.from([7]))).toEqual(Buffer.from([7]));
    expect(c.encode(null).length).toBe(0);
    expect(() => c.encode(5)).toThrow(expect.objectContaining({ code: 'E_ENCODE' }));
  });
});
