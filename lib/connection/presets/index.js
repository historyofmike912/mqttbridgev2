'use strict';
/** Preset registry: provider id -> preset module. */
const presets = {
  generic: require('./generic'),
  'aws-iot': require('./aws-iot'),
  'azure-iot-hub': require('./azure-iot-hub'),
  'azure-event-grid': require('./azure-event-grid'),
  clearblade: require('./clearblade'),
  hivemq: require('./hivemq'),
  emqx: require('./emqx'),
};

/** @param {string} id */
function getPreset(id) {
  return presets[id || 'generic'];
}

/** Summary for the UI: [{id, label, fields, defaults}] */
function listPresets() {
  return Object.values(presets).map((p) => ({ id: p.id, label: p.label, fields: p.fields, defaults: p.defaults }));
}

module.exports = { presets, getPreset, listPresets };
