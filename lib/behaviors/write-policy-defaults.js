'use strict';
/**
 * Write policy defaults (docs/protocol-format.md §8, docs/behaviors.md#writeback), shared by the
 * writeback behavior and the engine's fallback policy (lib/engine/writes.js), so a protocol
 * without writeback behaves the same way.
 */
const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  allow: undefined, // default: p.writable
  priority: 10,
  context: 'device',
  contextName: undefined,
  lifetime: 'none',
  extendOnWrite: true,
  onConflict: 'hold',
  onLocalOverride: 'yield',
  reassertAfter: 0,
  onError: 'keep',
  relinquish: Object.freeze(['onNull']),
  onDisconnect: 'keep',
  dedupe: true,
  confirm: 'command_reply',
});

const CONTEXT_NAMES = Object.freeze({
  integration: 'mqtt:{{ integration.id }}',
  device: 'mqtt:{{ integration.id }}:{{ group.device }}',
  point: 'mqtt:{{ integration.id }}:{{ p.uuid }}',
  message: 'mqtt:{{ integration.id }}:{{ group.device }}',
});

/**
 * Layer to put in a command-service write reference. The command service routes writes by
 * layer and falls back to the point's hpl_driver, but its writeback read (taken before the
 * first write of a command) needs a layer that has a driver, so an empty or "default"/"model"
 * layer makes that read fail. Prefer the point's driver layer, then its own data layer.
 * @param {{layer?: string, hplDriver?: string}} p PointView
 */
function writeLayerFor(p) {
  if (!p) return '';
  if (p.hplDriver) return String(p.hplDriver);
  const l = p.layer ? String(p.layer) : '';
  return l && l !== 'default' && l !== 'model' ? l : '';
}

module.exports = { DEFAULT_POLICY, CONTEXT_NAMES, writeLayerFor };
