import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const V = require('../../lib/nf/values');
const { JsonObjectSplitter, unwrapFrame, serializeParams } = require('../../lib/nf/stream');

describe('nf/values', () => {
  it('parses durations', () => {
    expect(V.parseDuration('500ms')).toBe(500);
    expect(V.parseDuration('30s')).toBe(30000);
    expect(V.parseDuration('5m')).toBe(300000);
    expect(V.parseDuration('1h30m')).toBe(5400000);
    expect(V.parseDuration(10)).toBe(10000);
    expect(V.parseDuration('PT5M')).toBe(300000);
    expect(V.parseDuration('1.5s')).toBe(1500);
    expect(V.parseDuration('none')).toBe(null);
    expect(() => V.parseDuration('5 parsecs')).toThrow(/invalid duration/);
  });

  it('converts protobuf Duration and Timestamp', () => {
    expect(V.msToDuration(300000)).toBe('300s');
    expect(V.msToDuration(1500)).toBe('1.5s');
    expect(V.toMs('2026-10-08T00:00:00Z')).toBe(Date.parse('2026-10-08T00:00:00Z'));
    expect(V.toMs(1728400000)).toBe(1728400000000);
    expect(V.toMs(1728400000000)).toBe(1728400000000);
    expect(V.toMs({ seconds: '10', nanos: 5e8 })).toBe(10500);
  });

  it('reads every hpl Value oneof', () => {
    expect(V.fromHplValue({ real: 1.5 }).value).toBe(1.5);
    expect(V.fromHplValue({ double: '2.5' }).value).toBe(2.5);
    expect(V.fromHplValue({ unsigned: 3 }).value).toBe(3);
    expect(V.fromHplValue({ signed: -3 }).value).toBe(-3);
    expect(V.fromHplValue({ boolean: true }).value).toBe(true);
    expect(V.fromHplValue({ characterString: 'on' }).value).toBe('on');
    expect(V.fromHplValue({ character_string: 'on' }).value).toBe('on');
    expect(V.fromHplValue({ null: true })).toMatchObject({ value: null, has: true });
    expect(V.fromHplValue({ real: 'NaN' }).value).toBe(null);
    expect(V.fromHplValue({ normalized: { real: 4, ts: '2026-01-01T00:00:00Z' } })).toMatchObject({ value: 4, ts: Date.parse('2026-01-01T00:00:00Z') });
    expect(V.fromHplValue({ ts: '2026-01-01T00:00:00Z' }).has).toBe(false);
  });

  it('writes hpl Values', () => {
    expect(V.toHplValue(1.5, 0)).toEqual({ ts: '1970-01-01T00:00:00.000Z', double: 1.5 });
    expect(V.toHplValue(true)).toEqual({ boolean: true });
    expect(V.toHplValue('x')).toEqual({ characterString: 'x' });
    expect(V.toHplValue(null)).toEqual({ null: true });
    expect(V.toHplValue(NaN)).toEqual({ null: true });
    expect(V.toHplValue(3, undefined, 'real')).toEqual({ real: 3 });
  });

  it('compares values for dedupe/echo', () => {
    expect(V.valuesEqual(21.5, 21.5000001)).toBe(true);
    expect(V.valuesEqual(true, 1)).toBe(true);
    expect(V.valuesEqual('21.5', 21.5)).toBe(true);
    expect(V.valuesEqual(1, 2)).toBe(false);
    expect(V.valuesEqual(null, 0)).toBe(false);
  });

  it('picks the protocol layer that has attributes, not the first hpl: entry (NF 3.10.9 read by id)', () => {
    // GET /api/v1/point/points-id?layer= on NF 3.10.9: layer "default", every site layer listed,
    // mostly empty, in a different order on each call.
    const empty = ['hpl:modbus:1', 'llm', 'automation', 'hpl:sparkplug:1', 'site', 'hpl:fox:1', 'mqtt', 'model:brick', 'hpl:bacnet:local', 'model', 'hpl:udmi:1'];
    const bacnet = { layer: 'hpl:bacnet:1', attrs: { device_id: '100099', object_id: 'ao.1', type: 'OBJECT_ANALOG_OUTPUT' } };
    for (let at = 0; at <= empty.length; at++) {
      const split = empty.map((layer) => ({ layer, attrs: {} }));
      split.splice(at, 0, bacnet);
      const v = V.pointView({ uuid: 'sp', name: 'SUPFLOSP', layer: 'default', splitAttrs: split });
      expect(v.layer).toBe('hpl:bacnet:1');
      expect(v.attrs.device_id).toBe('100099');
      expect(v.attrs.object_id).toBe('ao.1');
    }
    // a filled model layer still lands under model.*
    const withModel = V.pointView({ uuid: 'x', layer: 'default', splitAttrs: [{ layer: 'hpl:modbus:1', attrs: {} }, { layer: 'model', attrs: { equipRef: 'AHU-1' } }, bacnet] });
    expect(withModel.attrs.device_id).toBe('100099');
    expect(withModel.attrs['model.equipRef']).toBe('AHU-1');
  });

  it('builds a PointView from split NF JSON', () => {
    const p = {
      uuid: 'u1', name: 'SAT', layer: '',
      splitAttrs: [
        { layer: 'hpl:bacnet:1', attrs: { device_id: '1001', type: 'OBJECT_ANALOG_INPUT' } },
        { layer: 'model', attrs: { class: 'supplyAirTemp', markers: 'sensor,temp', equipRef: 'AHU-1' } },
      ],
      units: 'DEGREES_CELSIUS',
      latestValue: { ts: '2026-10-08T00:00:01Z', real: 13.2 },
      latestError: { ts: '2026-10-08T00:00:00Z', message: 'timeout' },
      writability: 'WRITABILITY_READ_ONLY',
    };
    const v = V.pointView(p);
    expect(v.layer).toBe('hpl:bacnet:1');
    expect(v.attrs.device_id).toBe('1001');
    expect(v.attrs['model.equipRef']).toBe('AHU-1');
    expect(v.class).toBe('supplyAirTemp');
    expect(v.markers).toEqual(['sensor', 'temp']);
    expect(v.units).toBe('DEGREES_CELSIUS');
    expect(v.value).toBe(13.2);
    expect(v.ts).toBe(Date.parse('2026-10-08T00:00:01Z'));
    expect(v.quality).toBe(1); // error older than the value
    expect(v.status.error).toBe(null);
    expect(v.writable).toBe(false);
  });

  it('derives quality from errors, stale and flags', () => {
    const base = { uuid: 'u', splitAttrs: [{ layer: 'hpl:x', attrs: {} }], latestValue: { ts: '2026-10-08T00:00:00Z', real: 1 } };
    const fault = V.pointView({ ...base, latestError: { ts: '2026-10-08T00:00:05Z', message: 'comm failure' } });
    expect(fault).toMatchObject({ quality: 0, status: { fault: true, stale: false, error: 'comm failure' } });
    const stale = V.pointView({ ...base, latestError: { ts: '2026-10-08T00:00:05Z', message: 'stale' } });
    expect(stale).toMatchObject({ quality: 0, status: { stale: true, fault: false } });
    expect(V.pointView({ ...base, qualityFlags: ['QUALITY_FLAG_STALE'] }).quality).toBe(0);
    expect(V.pointView({ uuid: 'n', splitAttrs: [] }).quality).toBe(0);
    expect(V.pointView({ ...base, units: 'UNITS_UNKNOWN' }).units).toBe(null);
  });

  it('derives writability', () => {
    const mk = (o) => V.pointView({ uuid: 'u', splitAttrs: [{ layer: 'hpl:bacnet:1', attrs: o.attrs || {} }], writability: o.w });
    expect(mk({ w: 'WRITABILITY_WRITABLE' }).writable).toBe(true);
    expect(mk({ attrs: { writable: 'true' }, w: 'WRITABILITY_READ_ONLY' }).writable).toBe(true);
    expect(mk({ attrs: { type: 'OBJECT_ANALOG_VALUE' } }).writable).toBe(true);
    expect(mk({ attrs: { type: 'OBJECT_ANALOG_INPUT' } }).writable).toBe(false);
  });
});

describe('nf/stream framing', () => {
  it('splits an envoy pretty-printed JSON array stream across chunks', () => {
    const s = new JsonObjectSplitter();
    const text = '[{\n "uuid": "a",\n "value": {"real": 1}\n}\n,{\n "uuid": "b}\\"{",\n "value": {}\n}\n]';
    const out = [];
    for (let i = 0; i < text.length; i += 7) out.push(...s.push(text.slice(i, i + 7)));
    expect(out.map((o) => o.uuid)).toEqual(['a', 'b}"{']);
  });

  it('splits grpc-gateway NDJSON and unwraps result/error', () => {
    const s = new JsonObjectSplitter();
    const out = s.push('{"result":{"uuid":"a"}}\n{"error":{"code":14,"message":"unavailable"}}\n');
    expect(unwrapFrame(out[0])).toEqual({ result: { uuid: 'a' } });
    expect(unwrapFrame(out[1]).error.code).toBe(14);
  });

  it('serializes repeated params the grpc way', () => {
    expect(serializeParams({ uuids: ['a', 'b'], wait: true, x: undefined })).toBe('uuids=a&uuids=b&wait=true');
  });
});
