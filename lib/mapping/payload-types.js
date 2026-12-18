'use strict';
/**
 * Per-asset payload types (Electracom "MQTT Mapping": each asset lists the MQTT payloads it gets,
 * e.g. metadata, state, pointset, config).
 *
 * An asset row's `payloadTypes` (array, or a string separated by commas, semicolons, pipes or
 * spaces) limits which routes run for that asset: outbound routes render nothing for it, and
 * inbound routes addressed to its device are refused. No `payloadTypes` (or an empty list, `*`
 * or `all`) means every route, which is how integrations behaved before this column existed.
 *
 * Names match route names case-insensitively, ignoring a leading `events/`, so the spec's
 * `events/pointset` selects the `pointset` route.
 */

/** @param {any} s */
function normalizePayloadType(s) {
  return String(s ?? '').trim().toLowerCase().replace(/^events[/_.-]/, '');
}

/**
 * @param {any} v array or delimited string
 * @returns {string[]} normalized names (empty = no restriction)
 */
function payloadTypeList(v) {
  if (v === undefined || v === null || v === '') return [];
  const list = Array.isArray(v) ? v : String(v).split(/[,;|\s]+/);
  return list.map(normalizePayloadType).filter(Boolean);
}

/**
 * Whether a route runs for an asset.
 * @param {any} asset asset row (or undefined)
 * @param {string} routeName
 */
function assetAllows(asset, routeName) {
  if (!asset || typeof asset !== 'object') return true;
  const list = payloadTypeList(asset.payloadTypes);
  if (!list.length || list.includes('*') || list.includes('all')) return true;
  return list.includes(normalizePayloadType(routeName));
}

module.exports = { assetAllows, payloadTypeList, normalizePayloadType };
