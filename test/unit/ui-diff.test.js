import { describe, it, expect } from 'vitest';
import { deepEqual, diffJson, diffLines, normaliseFixtureDiff } from '../../static/js/lib/diff.mjs';

describe('ui diff', () => {
  it('deepEqual handles nesting, undefined keys and tolerance', () => {
    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(deepEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(deepEqual([1], { 0: 1 })).toBe(false);
    expect(deepEqual(0.1 + 0.2, 0.3)).toBe(false);
    expect(deepEqual(0.1 + 0.2, 0.3, 1e-9)).toBe(true);
  });
  it('diffJson reports changed, removed and added paths', () => {
    const d = diffJson({ a: 1, b: { c: 2 }, arr: [1, 2] }, { a: 2, b: {}, arr: [1], extra: true });
    expect(d).toEqual([
      { path: '$.a', kind: 'changed', expected: 1, actual: 2 },
      { path: '$.b.c', kind: 'removed', expected: 2 },
      { path: '$.arr[1]', kind: 'removed', expected: 2 },
      { path: '$.extra', kind: 'added', actual: true },
    ]);
  });
  it('subset mode ignores extra keys and uses 1e-9 tolerance', () => {
    expect(diffJson({ a: 13.4 }, { a: 13.4 + 1e-12, b: 1 }, { subset: true })).toEqual([]);
    expect(diffJson({ 'odd key': 1 }, { 'odd key': 2 })[0].path).toBe('$["odd key"]');
  });
  it('diffLines produces an LCS edit script', () => {
    const ops = diffLines('a\nb\nc', 'a\nx\nc');
    expect(ops).toEqual([{ op: ' ', line: 'a' }, { op: '-', line: 'b' }, { op: '+', line: 'x' }, { op: ' ', line: 'c' }]);
    expect(diffLines('', 'a').filter((o) => o.op === '+')).toHaveLength(1);
  });
  it('normalises server fixture diffs', () => {
    expect(normaliseFixtureDiff(undefined).kind).toBe('none');
    expect(normaliseFixtureDiff('-a\n+b')).toEqual({ kind: 'text', text: '-a\n+b' });
    expect(normaliseFixtureDiff([{ path: '$.x' }]).kind).toBe('entries');
    const n = normaliseFixtureDiff({ expected: { v: 1 }, actual: { v: 2, extra: 1 } });
    expect(n.entries).toEqual([{ path: '$.v', kind: 'changed', expected: 1, actual: 2 }]);
    expect(normaliseFixtureDiff({ foo: 1 }).kind).toBe('json');
  });
});
