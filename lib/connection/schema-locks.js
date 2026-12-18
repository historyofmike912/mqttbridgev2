'use strict';
/**
 * Locks table for the profile schema's root "x-locks" ({provider: [{field, value, reason}]}),
 * computed from each preset's locks() with its defaults applied (i.e. for the default
 * authMode / transport). resolveConnection is authoritative; it may add or change locks
 * when the profile picks another authMode or transport.
 */
const { presets } = require('./presets');
const { deepMerge } = require('./util');

function buildLocksTable() {
  const out = {};
  for (const [id, p] of Object.entries(presets)) {
    const profile = deepMerge(p.defaults || {}, { id: 'x', provider: id });
    out[id] = (p.locks ? p.locks(profile) : []).map(({ field, value, reason, derived }) => (derived ? { field, value, reason, derived: true } : { field, value, reason }));
  }
  return out;
}

module.exports = { buildLocksTable };
