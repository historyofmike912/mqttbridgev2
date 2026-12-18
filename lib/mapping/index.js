'use strict';
/**
 * lib/mapping: the integration `mapping` (assets + point templates + message templates):
 * CSV / combined-workbook import and export, and the asset/point-template join used by the
 * exporter. The MQTT Mapping workbook (.xlsx) is read without a dependency (./xlsx.js).
 */
const csv = require('./csv');
const join = require('./join');
const payloadTypes = require('./payload-types');

module.exports = Object.assign({}, csv, join, payloadTypes);
