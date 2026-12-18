'use strict';
/**
 * Topic mappers. The engine always works with *logical* topics; a mapper turns
 * them into broker topics (and back) and enforces provider topic policies.
 *
 * @typedef {object} TopicMapper
 * @property {string} kind
 * @property {boolean} aggregatesSubscriptions  true when several logical filters share one broker subscription
 *   (messages are then filtered locally against the logical filters)
 * @property {(topic: string, opts?: {qos?: number, retain?: boolean, properties?: any, contentType?: string}) => {topic: string, properties?: any}} outbound
 * @property {(rawTopic: string, packet?: any) => {topic: string, properties?: Record<string,string>, rawTopic: string}|null} inbound
 * @property {(subs: {filter: string, qos: number}[]) => {filter: string, qos: number}[]} subscribeFilters
 */
const { mkErr } = require('./util');

function policyErr(msg, extra) {
  return mkErr('E_TOPIC_POLICY', msg, extra);
}

function checkTopicName(topic) {
  if (typeof topic !== 'string' || topic.length === 0) throw policyErr('topic must be a non-empty string');
  if (/[+#]/.test(topic)) throw policyErr(`topic '${topic}' contains a wildcard`);
  if (topic.includes('\u0000')) throw policyErr('topic contains NUL');
}

/**
 * Identity mapper with optional validators.
 * @param {{kind?: string, validatePublish?: (t: string) => void, validateSubscribe?: (f: string) => void}} [o]
 * @returns {TopicMapper}
 */
function identityMapper(o = {}) {
  return {
    kind: o.kind || 'identity',
    aggregatesSubscriptions: false,
    outbound(topic, opts = {}) {
      checkTopicName(topic);
      if (o.validatePublish) o.validatePublish(topic);
      return { topic, properties: opts.properties };
    },
    inbound(rawTopic) {
      return { topic: rawTopic, rawTopic };
    },
    subscribeFilters(subs) {
      for (const s of subs) if (o.validateSubscribe) o.validateSubscribe(s.filter);
      return subs.map((s) => ({ filter: s.filter, qos: s.qos }));
    },
  };
}

/* ------------------------------------------------------------------ AWS */

const AWS_RESERVED_OK = [/^\$aws\/things\//, /^\$aws\/rules\//, /^\$aws\/certificates\//, /^\$aws\/provisioning-templates\//, /^\$aws\/events\//, /^\$aws\/sitewise\//, /^\$aws\/defender\//];

function awsCheck(t, what) {
  if (Buffer.byteLength(t) > 256) throw policyErr(`AWS IoT ${what} '${t.slice(0, 40)}…' is longer than 256 bytes`);
  let counted = t;
  const ingest = /^\$aws\/rules\/[^/]+\//.exec(t);
  if (ingest) counted = t.slice(ingest[0].length);
  const slashes = (counted.match(/\//g) || []).length;
  if (slashes > 7) throw policyErr(`AWS IoT ${what} '${t}' has more than 7 forward slashes (8 levels)`);
  if (t.startsWith('$') && !AWS_RESERVED_OK.some((r) => r.test(t))) {
    throw policyErr(`AWS IoT ${what} '${t}' uses a reserved '$' prefix`);
  }
}

function awsMapper() {
  return identityMapper({
    kind: 'aws-iot',
    validatePublish: (t) => awsCheck(t, 'topic'),
    validateSubscribe: (f) => awsCheck(f, 'topic filter'),
  });
}

/* -------------------------------------------------------- Azure IoT Hub */

function encodeBagKey(k) {
  // System properties keep their literal "$." prefix.
  if (k.startsWith('$.')) return '$.' + encodeURIComponent(k.slice(2));
  return encodeURIComponent(k);
}

/**
 * Encode an IoT Hub property bag (`k=v&k2=v2`).
 * @param {Record<string, string>} bag
 */
function encodePropertyBag(bag) {
  return Object.entries(bag)
    .filter(([, v]) => v != null)
    .map(([k, v]) => `${encodeBagKey(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
}

/** @param {string} s */
function decodePropertyBag(s) {
  /** @type {Record<string,string>} */
  const out = {};
  if (!s) return out;
  for (const part of s.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? '' : part.slice(i + 1);
    try {
      out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch (e) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * IoT Hub fixed topic policy.
 * @param {object} o
 * @param {string} o.deviceId
 * @param {string} [o.moduleId]
 * @param {string} [o.topicProperty]  default 'topic'
 * @param {string} [o.contentType]    default 'application/json'
 * @param {string} [o.contentEncoding] default 'utf-8'
 * @param {number} [o.maxSubscriptions] default 5
 * @returns {TopicMapper & {prefix: string}}
 */
function azureIotHubMapper({ deviceId, moduleId, topicProperty = 'topic', contentType = 'application/json', contentEncoding = 'utf-8', maxSubscriptions = 5 }) {
  const prefix = `devices/${deviceId}${moduleId ? `/modules/${moduleId}` : ''}`;
  const events = `${prefix}/messages/events/`;
  const devicebound = `${prefix}/messages/devicebound/`;
  const deviceboundFilter = `${devicebound}#`;
  const rawSubAllowed = [
    deviceboundFilter,
    '$iothub/twin/res/#',
    '$iothub/methods/POST/#',
    '$iothub/twin/PATCH/properties/desired/#',
  ];
  const isRaw = (t) => t.startsWith('devices/') || t.startsWith('$iothub/');

  return {
    kind: 'azure-iot-hub',
    prefix,
    aggregatesSubscriptions: true,
    outbound(topic, opts = {}) {
      checkTopicName(topic);
      if (isRaw(topic)) {
        if (topic.startsWith(events) || /^\$iothub\/twin\/(PATCH\/properties\/reported|GET)\/\?\$rid=/.test(topic) || topic.startsWith('$iothub/methods/res/')) {
          return { topic };
        }
        throw policyErr(`IoT Hub does not allow publishing to '${topic}'; device-to-cloud messages must go to ${events}`);
      }
      const props = opts.properties || {};
      /** @type {Record<string,string>} */
      const bag = { [topicProperty]: topic };
      const ct = opts.contentType || props.contentType || contentType;
      if (ct) bag['$.ct'] = ct;
      if (contentEncoding) bag['$.ce'] = contentEncoding;
      if (props.userProperties) {
        for (const [k, v] of Object.entries(props.userProperties)) if (!(k in bag)) bag[k] = Array.isArray(v) ? v.join(',') : String(v);
      }
      if (props.correlationData) bag['$.cid'] = Buffer.isBuffer(props.correlationData) ? props.correlationData.toString() : String(props.correlationData);
      return { topic: events + encodePropertyBag(bag) };
    },
    inbound(rawTopic) {
      if (rawTopic.startsWith(devicebound)) {
        const properties = decodePropertyBag(rawTopic.slice(devicebound.length));
        return { topic: properties[topicProperty] || 'devicebound', properties, rawTopic };
      }
      if (rawTopic === devicebound.slice(0, -1)) return { topic: 'devicebound', properties: {}, rawTopic };
      return { topic: rawTopic, rawTopic };
    },
    subscribeFilters(subs) {
      /** @type {Map<string, number>} */
      const out = new Map();
      for (const s of subs) {
        const qos = Math.min(s.qos ?? 0, 1);
        let f;
        if (isRaw(s.filter)) {
          if (/[+#]/.test(s.filter) && !rawSubAllowed.includes(s.filter)) {
            throw policyErr(`IoT Hub only allows the wildcard subscriptions ${rawSubAllowed.join(', ')}; got '${s.filter}'`);
          }
          if (s.filter.startsWith('devices/') && !s.filter.startsWith(devicebound)) {
            throw policyErr(`IoT Hub: '${s.filter}' is not this identity's cloud-to-device topic (${deviceboundFilter})`);
          }
          f = s.filter.startsWith(devicebound) ? deviceboundFilter : s.filter;
        } else {
          f = deviceboundFilter; // every logical filter rides on the C2D subscription
        }
        out.set(f, Math.max(out.get(f) ?? 0, qos));
      }
      if (out.size > maxSubscriptions) throw policyErr(`IoT Hub allows at most ${maxSubscriptions} subscriptions; ${out.size} needed`);
      return [...out].map(([filter, qos]) => ({ filter, qos }));
    },
  };
}

/* ------------------------------------------------------------ ClearBlade */

/**
 * ClearBlade / Google IoT Core style topics: /devices/{id}/events[/sub], /devices/{id}/state publish;
 * /devices/{id}/config, /devices/{id}/commands/#, /devices/{id}/errors subscribe.
 * Other device IDs are allowed (gateways publish on behalf of bound devices).
 */
function clearbladeMapper() {
  const pub = /^\/devices\/[^/+#]+\/(events(\/.+)?|state|attach|detach)$/;
  const sub = /^\/devices\/[^/+#]+\/(config|errors|commands(\/#|\/[^#+]+)?)$/;
  return identityMapper({
    kind: 'clearblade',
    validatePublish(t) {
      if (!pub.test(t)) throw policyErr(`ClearBlade only accepts publishes to /devices/{id}/events[/subfolder], /state, /attach or /detach; got '${t}'`);
    },
    validateSubscribe(f) {
      if (!sub.test(f)) throw policyErr(`ClearBlade only accepts subscriptions to /devices/{id}/config, /commands/# or /errors; got '${f}'`);
    },
  });
}

module.exports = {
  identityMapper,
  awsMapper,
  awsCheck,
  azureIotHubMapper,
  clearbladeMapper,
  encodePropertyBag,
  decodePropertyBag,
  checkTopicName,
};
