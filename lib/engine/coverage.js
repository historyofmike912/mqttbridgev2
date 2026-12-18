'use strict';
/**
 * Fixture coverage: which routes a protocol has, and which of them its fixtures exercise. Used by
 * the conformance suite (every bundled route needs a fixture) and by admin `check-draft`.
 */

/** Every route of a compiled protocol, as "role:direction:name". */
function routesOf(compiled) {
  const out = [];
  const roles = compiled.roles || {};
  if (roles.host) {
    for (const n of roles.host.inboundOrder || Object.keys(roles.host.inbound || {})) out.push(`host:inbound:${n}`);
    if (roles.host.writes) out.push('host:writes:writes');
  }
  if (roles.edge) {
    for (const n of roles.edge.outboundOrder || Object.keys(roles.edge.outbound || {})) out.push(`edge:outbound:${n}`);
    for (const n of roles.edge.inboundOrder || Object.keys(roles.edge.inbound || {})) out.push(`edge:inbound:${n}`);
  }
  return out;
}

/**
 * Routes a fixture exercises, following lib/engine/fixtures.js: an explicit `route`; for inbound
 * fixtures without one, every inbound route whose pattern matches the topic; for outbound
 * fixtures without one, the role's first outbound route; driverWrites cover host writes.
 */
async function coveredBy(compiled, fx) {
  const def = compiled.definition || {};
  const roles = compiled.roles || {};
  const role = fx.role || (fx.context ? 'edge' : def.roles && def.roles.host ? 'host' : 'edge');
  const r = roles[role];
  if (!r) return [];
  const out = [];
  if (fx.route) {
    if (r.inbound && r.inbound[fx.route]) out.push(`${role}:inbound:${fx.route}`);
    if (r.outbound && r.outbound[fx.route]) out.push(`${role}:outbound:${fx.route}`);
    if (role === 'host' && fx.route === 'writes' && r.writes) out.push('host:writes:writes');
  } else if (fx.inbound && r.inbound) {
    const params = typeof compiled.params === 'function' ? compiled.params(fx.params || {}) : fx.params || {};
    const ctx = { params, integration: { id: fx.integration || 'fixture', name: fx.name || 'fixture', role }, conn: { id: 'fixture' } };
    for (const name of r.inboundOrder || Object.keys(r.inbound)) {
      const route = r.inbound[name];
      let pat = route.pattern;
      try {
        if (route.needsBinding || !pat) pat = await route.bindPattern(ctx);
      } catch {
        pat = null;
      }
      if (pat && pat.match(fx.inbound.topic)) {
        out.push(`${role}:inbound:${name}`);
        if (route.final) break;
      }
    }
  } else if (fx.context && r.outbound) {
    const first = (r.outboundOrder || Object.keys(r.outbound))[0];
    if (first) out.push(`${role}:outbound:${first}`);
  }
  if (role === 'host' && Array.isArray(fx.driverWrites) && r.writes) out.push('host:writes:writes');
  return out;
}

/**
 * Routes that no fixture exercises, as "role:direction:name".
 * @param {any} compiled @returns {Promise<string[]>}
 */
async function uncoveredRoutes(compiled) {
  const covered = new Set();
  for (const fx of compiled.fixtures || []) for (const r of await coveredBy(compiled, fx)) covered.add(r);
  return routesOf(compiled).filter((r) => !covered.has(r));
}

module.exports = { routesOf, coveredBy, uncoveredRoutes };
