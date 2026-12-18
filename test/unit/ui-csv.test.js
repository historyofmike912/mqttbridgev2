import { describe, it, expect } from 'vitest';
import { parseCsv, parseCsvObjects, serializeCsv, detectDelimiter, csvField } from '../../static/js/lib/csv.mjs';

describe('ui csv', () => {
  it('parses quoted fields, escaped quotes and embedded newlines', () => {
    const rows = parseCsv('a,b,c\r\n"x, y","he said ""hi""","line1\nline2"\r\n');
    expect(rows).toEqual([['a', 'b', 'c'], ['x, y', 'he said "hi"', 'line1\nline2']]);
  });
  it('strips a BOM, skips blank lines, keeps empty fields', () => {
    expect(parseCsv('﻿a,b\n\n1,\n,2')).toEqual([['a', 'b'], ['1', ''], ['', '2']]);
  });
  it('handles a final line without newline and CR-only endings', () => {
    expect(parseCsv('a\rb\rc')).toEqual([['a'], ['b'], ['c']]);
  });
  it('detects semicolon and tab delimiters', () => {
    expect(detectDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(detectDelimiter('a\tb\n1\t2')).toBe('\t');
    expect(detectDelimiter('"a;b",c,d')).toBe(',');
    expect(parseCsv('a;b\n1;2')).toEqual([['a', 'b'], ['1', '2']]);
  });
  it('parses objects keyed by trimmed header', () => {
    const { columns, records } = parseCsvObjects(' device , room\nahu-1,B2\n');
    expect(columns).toEqual(['device', 'room']);
    expect(records).toEqual([{ device: 'ahu-1', room: 'B2' }]);
  });
  it('quotes only when needed and round-trips', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField(' lead')).toBe('" lead"');
    expect(csvField(null)).toBe('');
    const rows = [['a', 'b'], ['x,y', 'q"uote'], ['multi\nline', '']];
    expect(parseCsv(serializeCsv(rows))).toEqual(rows);
  });
});
