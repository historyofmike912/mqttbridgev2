'use strict';
/**
 * lib/connection — MQTT client, provider presets, credential helpers (internals §5).
 */
const { resolveConnection, validateProfile, withEndpoint, schema } = require('./resolve');
const { MqttConnection } = require('./connection');
const { testConnection } = require('./test-connection');
const { Backoff } = require('./backoff');
const { presets, getPreset, listPresets } = require('./presets');
const reasons = require('./reasons');
const topicPolicy = require('./topic-policy');
const { createFileSecrets, createMemorySecrets, topicMatches } = require('./util');
const { buildLocksTable } = require('./schema-locks');

module.exports = {
  resolveConnection,
  validateProfile,
  withEndpoint,
  profileSchema: schema,
  MqttConnection,
  testConnection,
  Backoff,
  presets,
  getPreset,
  listPresets,
  reasons,
  topicPolicy,
  createFileSecrets,
  createMemorySecrets,
  topicMatches,
  buildLocksTable,
  credentials: {
    sas: require('./credentials/sas'),
    jwt: require('./credentials/jwt'),
    sigv4: require('./credentials/sigv4'),
  },
};
