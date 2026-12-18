'use strict';
/**
 * nf-mqtt-bridge library entry. Sub-modules load lazily so a consumer that needs only one of
 * them (e.g. the admin hook running `validate`) does not pay for the rest.
 */
const lazy = (rel) => () => require(rel);
const modules = {
  engine: lazy('./engine'),
  mapping: lazy('./mapping'),
  template: lazy('./template'),
  topic: lazy('./topic'),
  codecs: lazy('./codecs'),
  protocol: lazy('./protocol'),
  connection: lazy('./connection'),
  behaviors: lazy('./behaviors'),
  nf: lazy('./nf'),
  nfFake: lazy('./nf/fake'),
};

const api = {};
for (const [k, get] of Object.entries(modules)) Object.defineProperty(api, k, { get, enumerable: true });
Object.defineProperty(api, 'Engine', { get: () => require('./engine').Engine, enumerable: true });
Object.defineProperty(api, 'Integration', { get: () => require('./engine').Integration, enumerable: true });
Object.defineProperty(api, 'runFixtures', { get: () => require('./engine').runFixtures, enumerable: true });

module.exports = api;
