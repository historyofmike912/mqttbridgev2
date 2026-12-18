'use strict';
/**
 * Shared helpers for the engine tests: an Integration factory over the real sibling modules
 * (template, topic, codecs, protocol rules, nf fake), a recording connection, a manual clock and
 * an in-memory store. Behaviors are injected per test through a small registry.
 */
const { Integration } = require('../../lib/engine/integration');
const { RecordingConnection } = require('../../lib/engine/recording-connection');
const { JsonStore } = require('../../lib/engine/store');
const { createManualClock } = require('../../lib/clock');
const nfFake = require('../../lib/nf/fake');

const NOW = 1728400000000;
const NS = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

/** Behavior registry over a map, falling back to the real catalogue. @param {Record<string, any>} [map] */
function behaviorRegistry(map = {}) {
  const real = require('../../lib/behaviors');
  return { get: (name) => map[name] || real.get(name) };
}

/** A behavior module from a plain instance factory. @param {(opts: any, api: any) => any} create @param {string[]} [roles] */
function behavior(create, roles) {
  return { name: 'test', roles, create };
}

/**
 * Minimal definition wrapper.
 * @param {any} roles @param {any} [extra]
 */
function def(roles, extra = {}) {
  return Object.assign({
    apiVersion: 'nf.mqtt/v1',
    kind: 'ProtocolDefinition',
    metadata: { id: 'test', name: 'Test', version: '1.0.0' },
    codecs: { j: { type: 'json' } },
    roles,
  }, extra);
}

/**
 * @param {any} definition
 * @param {any} config
 * @param {{conn?: any, nf?: any, clock?: any, behaviors?: Record<string, any>, offline?: boolean, store?: any, profile?: any, connected?: boolean}} [o]
 */
async function makeIntegration(definition, config, o = {}) {
  const clock = o.clock || createManualClock(NOW);
  const nf = o.nf || nfFake.create({ clock });
  const conn = o.offline ? null : o.conn || new RecordingConnection({ clock, connected: o.connected !== false });
  const integ = new Integration({
    config: Object.assign({ id: 'it', name: 'IT', connection: 'c1' }, config),
    protocol: definition,
    connection: conn,
    profile: o.profile,
    nf,
    clock,
    offline: !!o.offline,
    deps: { behaviors: behaviorRegistry(o.behaviors || {}) },
    store: o.store || new JsonStore({ file: null, clock }),
  });
  await integ.start();
  return { integ, nf, conn, clock };
}

/** Let pending promise callbacks and immediates run. */
async function flush(n = 5) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

module.exports = { makeIntegration, behaviorRegistry, behavior, def, flush, NOW, NS, RecordingConnection, JsonStore, createManualClock, nfFake };
