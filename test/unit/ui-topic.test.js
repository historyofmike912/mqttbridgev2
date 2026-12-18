import { describe, it, expect } from 'vitest';
import { topicSegments, mqttMatch, topicFilterMatches, abbreviateTopic } from '../../static/js/lib/topic.mjs';

describe('ui topic helpers', () => {
  it('classifies pattern segments and keeps templates whole', () => {
    const kinds = topicSegments('/r/{registry}/{type:A|B}/{dev?}/{rest...}/+/{{ a/b }}').map((s) => s.kind);
    expect(kinds).toEqual(['empty', 'literal', 'capture', 'enum', 'optional', 'rest', 'wild', 'template']);
    expect(topicSegments('')).toEqual([]);
  });
  it('matches MQTT filters', () => {
    expect(mqttMatch('a/+/c', 'a/b/c')).toBe(true);
    expect(mqttMatch('a/+/c', 'a/b/d')).toBe(false);
    expect(mqttMatch('a/#', 'a')).toBe(true);
    expect(mqttMatch('a/#', 'a/b/c')).toBe(true);
    expect(mqttMatch('#', '$SYS/x')).toBe(false);
    expect(mqttMatch('+/r/+', '/r/x')).toBe(true);
    expect(mqttMatch('a/b', 'a/b/c')).toBe(false);
  });
  it('filters by substring or wildcard', () => {
    expect(topicFilterMatches('', 'x')).toBe(true);
    expect(topicFilterMatches('POINTSET', '/r/HV/d/x/events/pointset')).toBe(true);
    expect(topicFilterMatches('/r/+/d/+/config', '/r/HV/d/x/config')).toBe(true);
    expect(topicFilterMatches('/r/+/d/+/config', '/r/HV/d/x/state')).toBe(false);
  });
  it('abbreviates long topics keeping the ends', () => {
    const t = 'spBv1.0/group/DDATA/node-with-a-long-name/device-with-an-even-longer-name/extra/levels';
    const a = abbreviateTopic(t, 50);
    expect(a.length).toBeLessThanOrEqual(50);
    expect(a.startsWith('spBv1.0/')).toBe(true);
    expect(a.endsWith('/levels')).toBe(true);
    expect(a).toContain('…');
    expect(abbreviateTopic('short/topic')).toBe('short/topic');
  });
});
