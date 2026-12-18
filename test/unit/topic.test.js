import { describe, it, expect } from 'vitest';
import topicModule from '../../lib/topic/index.js';
import tplModule from '../../lib/template/index.js';

const { compilePattern, compilePatternAsync, combinePatterns, renderTopic, filtersFor, dedupeFilters, covers, validateTopic } = topicModule;
const { compileValue } = tplModule;

function expectTopicError(fn, re) {
  let err;
  try { fn(); } catch (e) { err = e; }
  expect(err, 'expected an error').toBeDefined();
  expect(err.code).toBe('E_TOPIC');
  if (re) expect(err.message).toMatch(re);
}

async function expectTopicErrorAsync(fn, re) {
  let err;
  try { await fn(); } catch (e) { err = e; }
  expect(err, 'expected an error').toBeDefined();
  expect(err.code).toBe('E_TOPIC');
  if (re) expect(err.message).toMatch(re);
}

describe('compilePattern: Sparkplug', () => {
  const p = compilePattern('{ns}/{group}/{type:NDATA|DDATA}/{node}/{device?}');

  it('derives the filter', () => {
    expect(p.filter).toBe('+/+/+/+/#');
    expect(p.names).toEqual(['ns', 'group', 'type', 'node', 'device']);
  });

  it('matches device and node messages', () => {
    expect(p.match('spBv1.0/G/DDATA/N/D')).toEqual({ ns: 'spBv1.0', group: 'G', type: 'DDATA', node: 'N', device: 'D' });
    expect(p.match('spBv1.0/G/NDATA/N')).toEqual({ ns: 'spBv1.0', group: 'G', type: 'NDATA', node: 'N', device: '' });
  });

  it('rejects other enum values and too many levels', () => {
    expect(p.match('spBv1.0/G/DBIRTH/N/D')).toBeNull();
    expect(p.match('spBv1.0/G/DDATA/N/D/extra')).toBeNull();
    expect(p.match('spBv1.0/G/DDATA')).toBeNull();
    expect(p.match('spBv1.0/G/ddata/N/D')).toBeNull();
  });

  it('literal prefix gives a literal filter', () => {
    const q = compilePattern('spBv1.0/{group}/{type:NBIRTH|DBIRTH}/{node}/{device?}');
    expect(q.filter).toBe('spBv1.0/+/+/+/#');
    expect(q.match('spBv1.0/G/NBIRTH/N')).toEqual({ group: 'G', type: 'NBIRTH', node: 'N', device: '' });
    expect(q.match('spAv1.0/G/NBIRTH/N')).toBeNull();
  });
});

describe('compilePattern: segments', () => {
  it('literal-only pattern', () => {
    const p = compilePattern('a/b/c');
    expect(p.filter).toBe('a/b/c');
    expect(p.match('a/b/c')).toEqual({});
    expect(p.match('a/b')).toBeNull();
    expect(p.match('a/b/c/d')).toBeNull();
  });

  it('leading slash is an empty first level (UDMI)', () => {
    const p = compilePattern('/r/{registry}/d/{device}/state');
    expect(p.filter).toBe('/r/+/d/+/state');
    expect(p.match('/r/ZZ/d/AHU-1/state')).toEqual({ registry: 'ZZ', device: 'AHU-1' });
    expect(p.match('r/ZZ/d/AHU-1/state')).toBeNull();
    const q = compilePattern('r/{registry}/d/{device}/state');
    expect(q.match('/r/ZZ/d/AHU-1/state')).toBeNull();
  });

  it('multiple trailing optionals', () => {
    const p = compilePattern('a/{x?}/{y?}');
    expect(p.filter).toBe('a/#');
    expect(p.match('a')).toEqual({ x: '', y: '' });
    expect(p.match('a/1')).toEqual({ x: '1', y: '' });
    expect(p.match('a/1/2')).toEqual({ x: '1', y: '2' });
    expect(p.match('a/1/2/3')).toBeNull();
    expect(p.match('a/')).toEqual({ x: '', y: '' });
  });

  it('multi-level rest', () => {
    const p = compilePattern('{prefix...}');
    expect(p.filter).toBe('#');
    expect(p.match('a/b/c')).toEqual({ prefix: 'a/b/c' });
    const q = compilePattern('site/{rest...}');
    expect(q.filter).toBe('site/#');
    expect(q.match('site')).toEqual({ rest: '' });
    expect(q.match('site/a')).toEqual({ rest: 'a' });
    expect(q.match('site/a/b/c')).toEqual({ rest: 'a/b/c' });
    expect(q.match('other/a')).toBeNull();
  });

  it('optional followed by rest', () => {
    const p = compilePattern('d/{dev?}/{rest...}');
    expect(p.filter).toBe('d/#');
    expect(p.match('d')).toEqual({ dev: '', rest: '' });
    expect(p.match('d/x')).toEqual({ dev: 'x', rest: '' });
    expect(p.match('d/x/y/z')).toEqual({ dev: 'x', rest: 'y/z' });
  });

  it('rest is "the remaining levels" only at the end, e.g. "{prefix...}/config" is invalid', () => {
    expectTopicError(() => compilePattern('{prefix...}/config'), /last/);
  });

  it('enum captures with spaces around |', () => {
    const p = compilePattern('x/{kind: state | config }');
    expect(p.match('x/state')).toEqual({ kind: 'state' });
    expect(p.match('x/config')).toEqual({ kind: 'config' });
    expect(p.match('x/events')).toBeNull();
  });

  it('{name} matches an empty level, like MQTT +', () => {
    const p = compilePattern('a/{x}/b');
    expect(p.match('a//b')).toEqual({ x: '' });
  });

  it('wildcard patterns do not match $-topics', () => {
    expect(compilePattern('{a}/{b}').match('$SYS/x')).toBeNull();
    expect(compilePattern('{rest...}').match('$SYS/x')).toBeNull();
    expect(compilePattern('$aws/things/{thing}/shadow/{rest...}').match('$aws/things/T1/shadow/update/delta'))
      .toEqual({ thing: 'T1', rest: 'update/delta' });
  });

  it('unicode levels', () => {
    const p = compilePattern('bâtiment/{etage}');
    expect(p.match('bâtiment/2ème')).toEqual({ etage: '2ème' });
    expectTopicError(() => compilePattern('a/{étage}'), /bad placeholder/); // names are identifiers (t.name)
  });

  it('non-string topics do not match', () => {
    expect(compilePattern('a').match(undefined)).toBeNull();
  });
});

describe('compilePattern: invalid patterns', () => {
  it.each([
    ['', /non-empty/],
    ['a/+/b', /wildcard/],
    ['a/#', /wildcard/],
    ['a/dev-{id}', /whole level/],
    ['a/{x?}/b', /last/],
    ['a/{x?}/{y}', /last/],
    ['a/{1x}', /bad placeholder/],
    ['a/{x}/{x}', /duplicate/],
    ['a/{x:}', /bad placeholder|bad enum/],
    ['a/{x:a||b}', /bad enum/],
    ['a/{x:a/b}', /whole level|bad/],
    ['a/{x', /whole level/],
  ])('%s', (pattern, re) => {
    expectTopicError(() => compilePattern(pattern), re);
  });
});

describe('compilePattern: {{ expr }} segments', () => {
  const ctx = { params: { group_id: 'NF', prefix: 'site/a' }, integration: { id: 'int1' } };

  it('sync with simple paths from opts.context', () => {
    const p = compilePattern('spBv1.0/{{ params.group_id }}/{type:DDATA|NDATA}/{node}', { context: ctx });
    expect(p.filter).toBe('spBv1.0/NF/+/+');
    expect(p.match('spBv1.0/NF/DDATA/N1')).toEqual({ type: 'DDATA', node: 'N1' });
    expect(p.match('spBv1.0/XX/DDATA/N1')).toBeNull();
    expect(compilePattern('{{ $integration.id }}/{x}', { context: ctx }).filter).toBe('int1/+');
  });

  it('a rendered literal may span levels', () => {
    const p = compilePattern('{{ params.prefix }}/{device}/config', { context: ctx });
    expect(p.filter).toBe('site/a/+/config');
    expect(p.match('site/a/D1/config')).toEqual({ device: 'D1' });
  });

  it('opts.literals by position or by expression', () => {
    expect(compilePattern('x/{{ $upper(params.group_id) }}/{y}', { literals: ['NF'] }).filter).toBe('x/NF/+');
    expect(compilePattern('x/{{ $upper(params.group_id) }}/{y}', { literals: { '$upper(params.group_id)': 'NF' } }).filter).toBe('x/NF/+');
  });

  it('complex expressions without literals need compilePatternAsync', () => {
    expectTopicError(() => compilePattern("x/{{ $lowercase(params.group_id) & 'z' }}"), /compilePatternAsync/);
    expectTopicError(() => compilePattern('x/{{ params.missing }}', { context: ctx }), /undefined/);
  });

  it('compilePatternAsync renders with JSONata', async () => {
    const p = await compilePatternAsync("spBv1.0/{{ $lowercase(params.group_id) & '-x' }}/{node}", ctx);
    expect(p.filter).toBe('spBv1.0/nf-x/+');
    expect((await compilePatternAsync('plain/{a}', ctx)).filter).toBe('plain/+');
    await expectTopicErrorAsync(() => compilePatternAsync('x/{{ params.nope }}', ctx), /undefined/);
  });

  it('a rendered wildcard is rejected', () => {
    expectTopicError(() => compilePattern('x/{{ params.g }}', { context: { params: { g: '+' } } }), /wildcard/);
  });
});

describe('Pattern.format', () => {
  const p = compilePattern('spBv1.0/{group}/{type:NCMD|DCMD}/{node}/{device?}');
  it('builds topics from captures', () => {
    expect(p.format({ group: 'G', type: 'DCMD', node: 'N', device: 'D' })).toBe('spBv1.0/G/DCMD/N/D');
    expect(p.format({ group: 'G', type: 'NCMD', node: 'N' })).toBe('spBv1.0/G/NCMD/N');
  });
  it('validates captures', () => {
    expectTopicError(() => p.format({ group: 'G', type: 'XCMD', node: 'N' }), /one of/);
    expectTopicError(() => p.format({ group: 'G', type: 'NCMD' }), /missing/);
    expectTopicError(() => p.format({ group: 'G+', type: 'NCMD', node: 'N' }), /must not contain/);
  });
  it('round-trips with match', () => {
    const t = 'spBv1.0/G/DCMD/N/D';
    expect(p.format(p.match(t))).toBe(t);
    expect(compilePattern('a/{rest...}').format({ rest: 'x/y' })).toBe('a/x/y');
  });
});

describe('renderTopic', () => {
  const ctx = { params: { registry_id: 'ZZ' }, group: { device: 'AHU-1' } };

  it('renders compiled values and strings', async () => {
    const c = compileValue('/r/{{ params.registry_id }}/d/{{ group.device }}/events/pointset');
    expect(await renderTopic(c, ctx)).toBe('/r/ZZ/d/AHU-1/events/pointset');
    expect(await renderTopic('site/{{ group.device }}', ctx)).toBe('site/AHU-1');
    expect(await renderTopic('{{ 42 }}', ctx)).toBe('42');
  });

  it('rejects wildcards, empty and undefined results', async () => {
    await expectTopicErrorAsync(() => renderTopic('a/{{ "+" }}', ctx), /must not contain/);
    await expectTopicErrorAsync(() => renderTopic('a/#', ctx), /must not contain/);
    await expectTopicErrorAsync(() => renderTopic('{{ nope }}', ctx), /rendered to undefined/);
    await expectTopicErrorAsync(() => renderTopic('{{ "" }}', ctx), /empty/);
    await expectTopicErrorAsync(() => renderTopic({}, ctx), /compiled value/);
  });

  it('enforces the UTF-8 length limit', async () => {
    const long = 'é'.repeat(32768); // 65536 bytes
    await expectTopicErrorAsync(() => renderTopic('{{ t }}', { t: long }), /65535/);
    expect(await renderTopic('{{ t }}', { t: 'a'.repeat(65535) })).toHaveLength(65535);
  });

  it('optionally enforces AWS IoT limits', async () => {
    const eight = 'a/b/c/d/e/f/g/h'; // 7 slashes
    expect(await renderTopic(eight, {}, { aws: true })).toBe(eight);
    await expectTopicErrorAsync(() => renderTopic(eight + '/i', {}, { aws: true }), /AWS IoT allows 7/);
    await expectTopicErrorAsync(() => renderTopic('{{ t }}', { t: 'x'.repeat(257) }, { aws: true }), /AWS IoT allows 256/);
    expect(await renderTopic('$aws/things/t/shadow/name/n/update/accepted/x', {}, { aws: true })).toContain('$aws/');
    expect(await renderTopic(eight + '/i', {})).toBe(eight + '/i');
  });
});

describe('validateTopic', () => {
  it('filters allow whole-level wildcards only', () => {
    expect(validateTopic('a/+/#', { filter: true })).toBe('a/+/#');
    expectTopicError(() => validateTopic('a/#/b', { filter: true }), /#/);
    expectTopicError(() => validateTopic('a/b#', { filter: true }), /#/);
    expectTopicError(() => validateTopic('a/b+', { filter: true }), /\+/);
    expectTopicError(() => validateTopic('a\u0000b'), /U\+0000/);
    expectTopicError(() => validateTopic(5), /string/);
  });
});

describe('covers', () => {
  it.each([
    ['a/#', 'a', true],
    ['a/#', 'a/b/c', true],
    ['a/#', 'a/+', true],
    ['a/#', 'a/#', true],
    ['#', 'a/b', true],
    ['#', '/a', true],
    ['+/#', 'a', true],
    ['a/+', 'a/b', true],
    ['a/+', 'a/+', true],
    ['a/+', 'a', false],
    ['a/+', 'a/#', false],
    ['a/+', 'a/b/c', false],
    ['a/b', 'a/+', false],
    ['a', 'a/#', false],
    ['+/+', '+/b', true],
    ['+/b', '+/+', false],
    ['#', '$SYS/x', false],
    ['+/x', '$SYS/x', false],
    ['$SYS/#', '$SYS/x', true],
    ['+', '/a', false],
    ['+/+', '/a', true],
  ])('%s covers %s = %s', (a, b, want) => {
    expect(covers(a, b)).toBe(want);
  });
});

describe('dedupeFilters', () => {
  it('drops duplicates and covered filters, keeping first-seen order', () => {
    expect(dedupeFilters(['a/+', 'a/#'])).toEqual(['a/#']);
    expect(dedupeFilters(['a/b', 'x/y', 'a/b'])).toEqual(['a/b', 'x/y']);
    expect(dedupeFilters(['spBv1.0/G/+/+/#', 'spBv1.0/+/+/+/#', 'STATE/+'])).toEqual(['spBv1.0/+/+/+/#', 'STATE/+']);
    expect(dedupeFilters(['a/+/c', 'a/b/+', 'a/b/c'])).toEqual(['a/+/c', 'a/b/+']);
    expect(dedupeFilters(['a', 'a/#'])).toEqual(['a/#']);
    expect(dedupeFilters(['#', '$SYS/#', 'a/b'])).toEqual(['#', '$SYS/#']);
    expect(dedupeFilters(['/r/+/d/+/config', '/r/ZZ/d/+/config', 'r/ZZ/d/x/config'])).toEqual(['/r/+/d/+/config', 'r/ZZ/d/x/config']);
    expect(dedupeFilters([])).toEqual([]);
    expect(dedupeFilters(['', null, 'a'])).toEqual(['a']);
  });

  it('rejects invalid filters', () => {
    expectTopicError(() => dedupeFilters(['a/#/b']));
  });
});

describe('filtersFor', () => {
  it('derives and dedupes filters for patterns and strings', () => {
    const patterns = [
      compilePattern('spBv1.0/{group}/{type:NDATA|DDATA}/{node}/{device?}'),
      compilePattern('spBv1.0/{group}/{type:NBIRTH|DBIRTH}/{node}/{device?}'),
      compilePattern('spBv1.0/{group}/NDEATH/{node}'),
      compilePattern('spBv1.0/STATE/{host}'),
      'other/{x}',
    ];
    expect(filtersFor(patterns)).toEqual(['spBv1.0/+/+/+/#', 'spBv1.0/STATE/+', 'other/+']);
  });

  it('UDMI device role', () => {
    expect(filtersFor(['/r/{registry}/d/{device}/config', '/r/{registry}/d/{device}/commands/{rest...}']))
      .toEqual(['/r/+/d/+/config', '/r/+/d/+/commands/#']);
    expect(filtersFor('/r/{r}/d/{d}/{rest...}')).toEqual(['/r/+/d/+/#']);
  });
});

describe('combinePatterns', () => {
  const depths = ['{site}/{system}/{floor}/{device}/config', '{l1}/{l2}/{device}/config', '{l1}/{device}/config', '{device}/config'];

  it('returns a single pattern unchanged and refuses an empty list', () => {
    const one = compilePattern('a/{x}');
    expect(combinePatterns([one])).toBe(one);
    expectTopicError(() => combinePatterns([]), /at least one/);
  });

  it('matches with the first pattern that fits, so the device capture works at every depth', () => {
    const p = combinePatterns(depths.map((d) => compilePattern(d)));
    expect(p.match('hv/bms/03/ahu-1/config')).toEqual({ site: 'hv', system: 'bms', floor: '03', device: 'ahu-1' });
    expect(p.match('bms/03/ahu-1/config')).toEqual({ l1: 'bms', l2: '03', device: 'ahu-1' });
    expect(p.match('bms/ahu-1/config')).toEqual({ l1: 'bms', device: 'ahu-1' });
    expect(p.match('ahu-1/config')).toEqual({ device: 'ahu-1' });
    expect(p.match('a/b/c/d/e/config')).toBeNull();
    expect(p.match('hv/bms/03/ahu-1/state')).toBeNull();
  });

  it('subscribes with one filter per pattern, deduplicated', () => {
    const p = combinePatterns(depths.map((d) => compilePattern(d)));
    expect(p.filters).toEqual(['+/+/+/+/config', '+/+/+/config', '+/+/config', '+/config']);
    expect(p.filter).toBe('+/+/+/+/config');
    expect(filtersFor([p])).toEqual(p.filters);
    expect(combinePatterns([compilePattern('a/{x}'), compilePattern('a/{rest...}')]).filters).toEqual(['a/#']);
  });

  it('formats with the first pattern that has all its captures', () => {
    const p = combinePatterns(depths.map((d) => compilePattern(d)));
    expect(p.format({ site: 'hv', system: 'bms', floor: '03', device: 'd' })).toBe('hv/bms/03/d/config');
    expect(p.format({ device: 'd' })).toBe('d/config');
  });
});
