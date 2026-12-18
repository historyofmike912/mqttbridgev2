// Regression (live on NF 3.10.9): writes to app-layer points with layer '' reached the driver via
// hpl_driver, but the command service's writeback read failed ("Error reading writeback value").
import { describe, it, expect } from 'vitest';
import defaults from '../../lib/behaviors/write-policy-defaults.js';

const { writeLayerFor } = defaults;

describe('writeLayerFor', () => {
  it('prefers the point driver layer', () => {
    expect(writeLayerFor({ layer: 'default', hplDriver: 'mqtt' })).toBe('mqtt');
  });
  it('uses the data layer for protocol and app layers', () => {
    expect(writeLayerFor({ layer: 'hpl:bacnet:1' })).toBe('hpl:bacnet:1');
    expect(writeLayerFor({ layer: 'mqtt' })).toBe('mqtt');
  });
  it('leaves union layers empty so the service resolves them', () => {
    expect(writeLayerFor({ layer: 'default' })).toBe('');
    expect(writeLayerFor({ layer: 'model' })).toBe('');
    expect(writeLayerFor({})).toBe('');
  });
});
