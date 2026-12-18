'use strict';
/**
 * The mapping's message templates (Electracom "MQTT Mapping", templates tab): one row per payload
 * type giving its topic and/or payload template. At integration start they become route
 * overrides, merged by route name exactly like the integration's own `overrides` (which are
 * applied after them, so a hand-written override still wins).
 *
 * Row fields (lib/mapping/csv.js FIELDS.templates):
 *   messageType  payload type / route name (`events/pointset` matches route `pointset`)
 *   route        explicit route name (wins over messageType)
 *   topic        the route's topic, in the route's own syntax: a `{{ }}` template for outbound
 *                routes, a `{name}` pattern for inbound routes
 *   payload      outbound payload template: JSON or YAML text (or an object). It replaces the
 *                route's payload. A string that is a single `{{ expression }}` stays an expression.
 *   codec, qos, retain   optional route settings
 */
const YAML = require('yaml');
const { normalizePayloadType } = require('./payload-types');

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

/** @param {any} v */
function parsePayload(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (/^\{\{[\s\S]*\}\}$/.test(s)) return s; // expression form
  try { return JSON.parse(s); } catch (_) { /* not JSON */ }
  const doc = YAML.parse(s); // throws with a position on bad YAML
  return doc;
}

/**
 * @param {any[]} rows mapping.templates
 * @param {any} def protocol definition (after extends)
 * @param {'edge'|'host'} role
 * @returns {{overrides: any|null, errors: string[], applied: {route: string, fields: string[]}[]}}
 */
function templatesToOverrides(rows, def, role) {
  const errors = [];
  const applied = [];
  if (!Array.isArray(rows) || !rows.length) return { overrides: null, errors, applied };
  const r = (def && def.roles && def.roles[role]) || {};
  const outbound = (r.outbound || []).map((x) => x.name);
  const inbound = (r.inbound || []).map((x) => x.name);
  const byNorm = new Map();
  for (const n of outbound) byNorm.set(normalizePayloadType(n), { name: n, dir: 'outbound' });
  for (const n of inbound) if (!byNorm.has(normalizePayloadType(n))) byNorm.set(normalizePayloadType(n), { name: n, dir: 'inbound' });
  const out = { outbound: [], inbound: [] };
  rows.forEach((row, i) => {
    if (!isPlainObject(row)) return;
    const label = `templates: row ${i + 2}`;
    const key = row.route !== undefined && row.route !== '' ? row.route : row.messageType;
    if (key === undefined || key === '') { errors.push(`${label}: no message type`); return; }
    const hit = byNorm.get(normalizePayloadType(key));
    if (!hit) { errors.push(`${label}: "${key}" is not a ${role} route of ${(def.metadata && def.metadata.id) || 'the protocol'} (routes: ${[...outbound, ...inbound].join(', ')})`); return; }
    const o = { name: hit.name };
    const fields = [];
    if (row.topic !== undefined && row.topic !== '') { o.topic = String(row.topic); fields.push('topic'); }
    if (row.payload !== undefined && row.payload !== '') {
      if (hit.dir === 'inbound') { errors.push(`${label}: ${hit.name} is an inbound route; only its topic can be set here`); return; }
      let p;
      try { p = parsePayload(row.payload); } catch (e) { errors.push(`${label}: payload is not valid JSON or YAML: ${e.message}`); return; }
      o.payload = isPlainObject(p) && p.$replace === undefined ? Object.assign({ $replace: true }, p) : p;
      fields.push('payload');
    }
    if (row.codec !== undefined && row.codec !== '') { o.codec = String(row.codec); fields.push('codec'); }
    if (hit.dir === 'outbound') {
      if (row.qos !== undefined && row.qos !== '') { o.qos = Number(row.qos); fields.push('qos'); }
      if (row.retain !== undefined && row.retain !== '') { o.retain = row.retain === true || /^(true|yes|1|y)$/i.test(String(row.retain)); fields.push('retain'); }
    }
    if (!fields.length) return;
    out[hit.dir].push(o);
    applied.push({ route: hit.name, fields });
  });
  const roleOv = {};
  if (out.outbound.length) roleOv.outbound = out.outbound;
  if (out.inbound.length) roleOv.inbound = out.inbound;
  return { overrides: Object.keys(roleOv).length ? { roles: { [role]: roleOv } } : null, errors, applied };
}

module.exports = { templatesToOverrides, parsePayload };
