import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { joinPoint, matchAsset, predicateMatches } = require('../../lib/mapping/join');

const p = (over) => Object.assign({ uuid: 'u', name: 'SAT', layer: 'model', device: 'AHU-1', class: 'supplyAirTemp', attrs: { equipRef: 'AHU-1', class: 'supplyAirTemp', 'model.siteRef': 'S1' } }, over);

describe('mapping join', () => {
  it('matches assets by predicate first, else by device', () => {
    const assets = [{ device: 'ahu-x', match: { equipRef: 'AHU-9' } }, { device: 'AHU-1', room: 'R1' }];
    expect(matchAsset(assets, p())).toEqual({ device: 'AHU-1', room: 'R1' });
    expect(matchAsset(assets, p({ attrs: { equipRef: 'AHU-9' } }))).toEqual(assets[0]);
    expect(matchAsset(assets, p({ device: 'nope' }))).toBe(null);
  });

  it('matches point templates by subtype plus predicate', () => {
    const mapping = {
      assets: [{ device: 'AHU-1', subtype: 'AHU' }],
      pointTemplates: [
        { subtype: 'VAV', match: { class: 'supplyAirTemp' }, name: 'wrong' },
        { subtype: 'AHU', match: { class: 'supplyAirTemp' }, name: 'right' },
      ],
    };
    expect(joinPoint(mapping, p()).map.name).toBe('right');
    expect(joinPoint({ pointTemplates: mapping.pointTemplates }, p()).map).toBe(null);
    expect(joinPoint({ pointTemplates: [{ match: { class: 'supplyAirTemp' }, name: 'any' }] }, p()).map.name).toBe('any');
  });

  it('predicates: arrays, wildcard, regex, exists, other layers', () => {
    expect(predicateMatches({ class: ['a', 'supplyAirTemp'] }, p())).toBe(true);
    expect(predicateMatches({ equipRef: '*' }, p())).toBe(true);
    expect(predicateMatches({ name: '/^s/i' }, p())).toBe(true);
    expect(predicateMatches({ missing: { exists: false } }, p())).toBe(true);
    expect(predicateMatches({ siteRef: 'S1' }, p())).toBe(true);
    expect(predicateMatches({ 'model.siteRef': 'S2' }, p())).toBe(false);
  });
});
