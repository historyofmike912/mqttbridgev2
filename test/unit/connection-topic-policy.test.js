import { describe, it, expect } from 'vitest';
import tp from '../../lib/connection/topic-policy.js';
import util from '../../lib/connection/util.js';

describe('Azure IoT Hub topic mapper', () => {
  const m = tp.azureIotHubMapper({ deviceId: 'dev1' });
  const mm = tp.azureIotHubMapper({ deviceId: 'dev1', moduleId: 'mod' });

  it('maps a logical topic into the D2C property bag with $.ct/$.ce', () => {
    expect(m.outbound('spBv1.0/G/NDATA/N').topic).toBe('devices/dev1/messages/events/topic=spBv1.0%2FG%2FNDATA%2FN&$.ct=application%2Fjson&$.ce=utf-8');
    expect(mm.outbound('a/b', { contentType: 'application/octet-stream' }).topic).toBe('devices/dev1/modules/mod/messages/events/topic=a%2Fb&$.ct=application%2Foctet-stream&$.ce=utf-8');
  });

  it('adds MQTT 5 style user properties to the bag', () => {
    const t = m.outbound('x', { properties: { userProperties: { site: 'HQ 1', topic: 'ignored' } } }).topic;
    expect(t).toBe('devices/dev1/messages/events/topic=x&$.ct=application%2Fjson&$.ce=utf-8&site=HQ%201');
  });

  it('round-trips the property bag', () => {
    const t = m.outbound('udmi/HV/ahu-1/events/pointset').topic;
    const bag = t.split('/messages/events/')[1];
    expect(tp.decodePropertyBag(bag)).toEqual({ topic: 'udmi/HV/ahu-1/events/pointset', '$.ct': 'application/json', '$.ce': 'utf-8' });
  });

  it('allows raw D2C/twin topics, refuses other raw topics', () => {
    expect(m.outbound('devices/dev1/messages/events/a=b').topic).toBe('devices/dev1/messages/events/a=b');
    expect(m.outbound('$iothub/twin/PATCH/properties/reported/?$rid=1').topic).toBe('$iothub/twin/PATCH/properties/reported/?$rid=1');
    expect(() => m.outbound('devices/other/messages/events/')).toThrow(/does not allow/);
    expect(() => m.outbound('a/+/b')).toThrow(/wildcard/);
  });

  it('un-maps inbound C2D topics to the logical topic', () => {
    const r = m.inbound('devices/dev1/messages/devicebound/%24.to=%2Fdevices%2Fdev1%2Fmessages%2Fdevicebound&topic=udmi%2FHV%2Fahu-1%2Fconfig&x=1');
    expect(r.topic).toBe('udmi/HV/ahu-1/config');
    expect(r.properties).toMatchObject({ '$.to': '/devices/dev1/messages/devicebound', x: '1' });
    expect(m.inbound('devices/dev1/messages/devicebound/x=1').topic).toBe('devicebound');
    expect(m.inbound('$iothub/twin/res/200/?$rid=1').topic).toBe('$iothub/twin/res/200/?$rid=1');
  });

  it('collapses logical subscriptions onto devicebound/#, QoS <= 1', () => {
    expect(m.subscribeFilters([{ filter: 'udmi/+/+/config', qos: 2 }, { filter: 'udmi/+/+/commands/#', qos: 0 }]))
      .toEqual([{ filter: 'devices/dev1/messages/devicebound/#', qos: 1 }]);
    expect(m.subscribeFilters([{ filter: 'x', qos: 0 }, { filter: '$iothub/twin/res/#', qos: 0 }, { filter: '$iothub/methods/POST/#', qos: 1 }]))
      .toEqual([{ filter: 'devices/dev1/messages/devicebound/#', qos: 0 }, { filter: '$iothub/twin/res/#', qos: 0 }, { filter: '$iothub/methods/POST/#', qos: 1 }]);
  });

  it('rejects wildcard subscribes other than devicebound/# and foreign devices', () => {
    expect(() => m.subscribeFilters([{ filter: 'devices/dev1/messages/devicebound/+', qos: 0 }])).toThrow(/wildcard/);
    expect(() => m.subscribeFilters([{ filter: '$iothub/#', qos: 0 }])).toThrow(/wildcard/);
    expect(() => m.subscribeFilters([{ filter: 'devices/other/messages/devicebound/#', qos: 0 }])).toThrow(/wildcard|not this identity/);
  });

  it('enforces max 5 subscriptions', () => {
    const subs = ['$iothub/twin/res/#', '$iothub/methods/POST/#', '$iothub/twin/PATCH/properties/desired/#', '$iothub/twin/res/200', '$iothub/twin/res/204', 'x'].map((filter) => ({ filter, qos: 0 }));
    expect(() => m.subscribeFilters(subs)).toThrow(/at most 5/);
  });
});

describe('AWS IoT topic validation', () => {
  const m = tp.awsMapper();
  it('accepts normal topics and $aws/things shadows', () => {
    expect(m.outbound('a/b/c').topic).toBe('a/b/c');
    expect(m.outbound('$aws/things/t1/shadow/update').topic).toBe('$aws/things/t1/shadow/update');
  });
  it('rejects >256 bytes, >7 slashes and other $ topics', () => {
    expect(() => m.outbound('x'.repeat(257))).toThrow(/256/);
    expect(() => m.outbound('1/2/3/4/5/6/7/8/9')).toThrow(/7 forward slashes/);
    expect(m.outbound('$aws/rules/myrule/1/2/3/4/5/6/7/8').topic).toBeTruthy(); // Basic Ingest prefix not counted
    expect(() => m.outbound('$SYS/x')).toThrow(/reserved/);
    expect(() => m.subscribeFilters([{ filter: '1/2/3/4/5/6/7/8/#', qos: 0 }])).toThrow(/slashes/);
  });
});

describe('ClearBlade topic validation', () => {
  const m = tp.clearbladeMapper();
  it('allows device events/state and config/commands subscriptions', () => {
    expect(m.outbound('/devices/d1/events').topic).toBe('/devices/d1/events');
    expect(m.outbound('/devices/d1/events/points').topic).toBe('/devices/d1/events/points');
    expect(m.outbound('/devices/d1/state').topic).toBe('/devices/d1/state');
    expect(m.subscribeFilters([{ filter: '/devices/d1/config', qos: 1 }, { filter: '/devices/d1/commands/#', qos: 0 }])).toHaveLength(2);
  });
  it('rejects anything else', () => {
    expect(() => m.outbound('devices/d1/events')).toThrow(/ClearBlade/);
    expect(() => m.outbound('/devices/d1/config')).toThrow(/ClearBlade/);
    expect(() => m.subscribeFilters([{ filter: '/devices/+/config', qos: 0 }])).toThrow(/ClearBlade/);
  });
});

describe('topicMatches', () => {
  it('handles + # $share and $ topics', () => {
    expect(util.topicMatches('a/+/c', 'a/b/c')).toBe(true);
    expect(util.topicMatches('a/#', 'a')).toBe(true);
    expect(util.topicMatches('a/#', 'a/b/c')).toBe(true);
    expect(util.topicMatches('a/+', 'a/b/c')).toBe(false);
    expect(util.topicMatches('#', '$SYS/x')).toBe(false);
    expect(util.topicMatches('$share/g/a/+', 'a/b')).toBe(true);
  });
});

describe('util', () => {
  it('interpolate leaves unknown placeholders', () => {
    expect(util.interpolate('nf-{{ site.id }}-{{x}}', { site: { id: 'hq' } })).toBe('nf-hq-{{x}}');
  });
  it('file secrets refuse path traversal', async () => {
    const s = util.createFileSecrets('/tmp/nonexistent-secrets');
    await expect(s.get('../etc/passwd')).rejects.toThrow(/escapes/);
  });
});
