import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { deepMerge, mergeDefinition, clean } = require('../../lib/protocol/merge');

describe('deepMerge (§9)', () => {
  it('merges objects key by key and replaces scalars', () => {
    expect(deepMerge({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 9 }, e: 5 })).toEqual({ a: 1, b: { c: 9, d: 3 }, e: 5 });
    expect(deepMerge({ a: { x: 1 } }, { a: 'str' })).toEqual({ a: 'str' });
    expect(deepMerge({ a: 'str' }, { a: { x: 1 } })).toEqual({ a: { x: 1 } });
    expect(deepMerge({ a: 1 }, { a: null })).toEqual({ a: null });
  });

  it('merges arrays of named objects by name, appending new ones', () => {
    const base = [{ name: 'a', x: 1, y: { z: 1 } }, { name: 'b', x: 2 }];
    const over = [{ name: 'b', x: 20 }, { name: 'c', x: 3 }, { name: 'a', y: { w: 2 } }];
    expect(deepMerge(base, over)).toEqual([
      { name: 'a', x: 1, y: { z: 1, w: 2 } },
      { name: 'b', x: 20 },
      { name: 'c', x: 3 },
    ]);
  });

  it('$remove drops a named element and never survives', () => {
    expect(deepMerge([{ name: 'a' }, { name: 'b' }], [{ name: 'a', $remove: true }, { name: 'zz', $remove: true }])).toEqual([{ name: 'b' }]);
  });

  it('replaces other arrays', () => {
    expect(deepMerge([1, 2, 3], [4])).toEqual([4]);
    expect(deepMerge([{ name: 'a' }, { x: 1 }], [{ name: 'b' }])).toEqual([{ name: 'b' }]);
    expect(deepMerge([{ name: 'a' }], [{ x: 1 }])).toEqual([{ x: 1 }]);
    expect(deepMerge(['a'], [])).toEqual([]);
  });

  it('$replace replaces an object instead of merging', () => {
    expect(deepMerge({ p: { a: 1, b: 2 } }, { p: { $replace: true, c: 3 } })).toEqual({ p: { c: 3 } });
    // nested directives inside a replacement are cleaned too
    expect(deepMerge({ p: { a: 1 } }, { p: { $replace: true, l: [{ name: 'x', $remove: true }, { name: 'y' }] } })).toEqual({ p: { l: [{ name: 'y' }] } });
  });

  it('does not mutate inputs and returns copies', () => {
    const base = { a: { b: [{ name: 'x', v: 1 }] } };
    const over = { a: { b: [{ name: 'x', v: 2 }] } };
    const snapshot = JSON.stringify([base, over]);
    const out = deepMerge(base, over);
    expect(JSON.stringify([base, over])).toBe(snapshot);
    out.a.b[0].v = 99;
    expect(base.a.b[0].v).toBe(1);
  });

  it('clean strips directives from a standalone value', () => {
    expect(clean({ $replace: true, a: [{ name: 'q', $remove: true }, { name: 'r', $remove: false }] })).toEqual({ a: [{ name: 'r', $remove: false }] });
  });

  it('merges payload templates key by key', () => {
    const base = { payload: { version: '1.5.2', points: { $eachMap: '{{ points }}', $as: 'p' } } };
    expect(deepMerge(base, { payload: { timestamp: '{{ $ts(now) }}' } }).payload).toEqual({
      version: '1.5.2',
      points: { $eachMap: '{{ points }}', $as: 'p' },
      timestamp: '{{ $ts(now) }}',
    });
  });
});

describe('mergeDefinition', () => {
  const base = {
    apiVersion: 'nf.mqtt/v1',
    kind: 'ProtocolDefinition',
    metadata: { id: 'base', name: 'Base', version: '1.0.0', description: 'base', extends: ['root'] },
    parameters: [{ name: 'a', type: 'string', default: 'x' }],
  };
  it('never inherits metadata; records the chain; drops extends', () => {
    const child = { extends: 'base', metadata: { id: 'child', name: 'Child', version: '2.0.0' }, parameters: [{ name: 'a', default: 'y' }] };
    const out = mergeDefinition(base, child);
    expect(out.metadata).toEqual({ id: 'child', name: 'Child', version: '2.0.0', extends: ['base', 'root'] });
    expect(out).not.toHaveProperty('extends');
    expect(out.apiVersion).toBe('nf.mqtt/v1');
    expect(out.parameters).toEqual([{ name: 'a', type: 'string', default: 'y' }]);
    expect(Object.keys(out).slice(0, 3)).toEqual(['apiVersion', 'kind', 'metadata']);
  });
});
