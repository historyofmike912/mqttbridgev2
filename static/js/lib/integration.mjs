// Integration config helpers: write-policy fields (format §8), roles, validation. Pure.

import { parseDuration } from './format.mjs';

/** Write policy controls (format §8). `modeDuration` fields encode "mode:duration". */
export const WRITE_POLICY_FIELDS = [
  { path: 'enabled', type: 'boolean', title: 'Writes enabled', description: 'Kill switch for all inbound writes from this integration', default: true },
  { path: 'priority', type: 'integer', title: 'Priority', minimum: 1, maximum: 16, description: 'Command service system priority (1 = highest)', default: 10 },
  { path: 'lifetime', type: 'string', title: 'Lifetime', description: '"none" (persistent), a duration (30m) or {{ expr }}', placeholder: 'none' },
  { path: 'extendOnWrite', type: 'boolean', title: 'Extend on write', description: 'Refresh the lifetime on every write', default: true },
  { path: 'context', type: 'enum', title: 'Command context', enum: ['integration', 'device', 'point', 'message'], default: 'device', description: 'Scope of one command-service context' },
  { path: 'contextName', type: 'string', title: 'Context name', description: 'Template, e.g. mqtt:{{ integration.id }}:{{ group.device }}', advanced: true },
  { path: 'onConflict', type: 'enum', title: 'On conflict', enum: ['hold', 'yield'], default: 'hold', description: 'hold (default) = keep our value in its priority slot; yield = drop our command when another command writes the point' },
  { path: 'onLocalOverride', type: 'enum', title: 'On local override', enum: ['yield', 'hold', 'reassert'], default: 'yield', description: 'When the BMS or an operator writes the point' },
  { path: 'reassertAfter', type: 'duration', title: 'Reassert after', showIf: { onLocalOverride: 'reassert' }, placeholder: '0s' },
  { path: 'onError', type: 'enum', title: 'On error', enum: ['keep', 'cancel'], default: 'keep' },
  { path: 'relinquish', type: 'multi', title: 'Relinquish', enum: ['onNull', 'onAbsent', 'never'], default: ['onNull'], description: 'When to clear our write' },
  { path: 'onDisconnect', type: 'modeDuration', title: 'On disconnect', modes: ['keep', 'release', 'release_after'], durationModes: ['release_after'], default: 'keep' },
  { path: 'dedupe', type: 'boolean', title: 'Dedupe', description: 'Skip unchanged values (retained redelivery, repeated config)', default: true },
  { path: 'confirm', type: 'modeDuration', title: 'Confirm', modes: ['none', 'command_reply', 'point_error_window', 'echo'], durationModes: ['point_error_window', 'echo'], default: 'command_reply' },
  { path: 'allow', type: 'string', title: 'Allow expression', description: 'Per-point allow, e.g. {{ p.writable }}', advanced: true },
];

/** "release_after:5m" -> {mode: 'release_after', duration: '5m'} */
export function splitModeDuration(v) {
  if (v === undefined || v === null || v === '') return { mode: '', duration: '' };
  const s = String(v);
  const i = s.indexOf(':');
  return i < 0 ? { mode: s, duration: '' } : { mode: s.slice(0, i), duration: s.slice(i + 1) };
}

export function joinModeDuration(mode, duration, durationModes = []) {
  if (!mode) return undefined;
  if (durationModes.includes(mode)) return `${mode}:${duration || defaultDurationFor(mode)}`;
  return mode;
}

function defaultDurationFor(mode) {
  return mode === 'echo' ? '10s' : mode === 'point_error_window' ? '6s' : '5m';
}

/** Validate a write policy object; returns [{path, message}]. */
export function validateWritePolicy(wp) {
  const errors = [];
  if (!wp) return errors;
  if (wp.priority !== undefined && (!Number.isInteger(wp.priority) || wp.priority < 1 || wp.priority > 16)) errors.push({ path: 'priority', message: 'Priority must be 1–16' });
  if (wp.lifetime !== undefined && wp.lifetime !== 'none' && !String(wp.lifetime).includes('{{') && parseDuration(wp.lifetime) === null) {
    errors.push({ path: 'lifetime', message: 'Lifetime must be "none", a duration (30m) or {{ expr }}' });
  }
  for (const f of WRITE_POLICY_FIELDS.filter((x) => x.type === 'modeDuration')) {
    const v = wp[f.path];
    if (v === undefined) continue;
    const { mode, duration } = splitModeDuration(v);
    if (!f.modes.includes(mode)) errors.push({ path: f.path, message: `${f.title}: unknown mode "${mode}"` });
    else if (f.durationModes.includes(mode) && parseDuration(duration) === null) errors.push({ path: f.path, message: `${f.title}: invalid duration "${duration}"` });
  }
  if (wp.reassertAfter !== undefined && parseDuration(wp.reassertAfter) === null) errors.push({ path: 'reassertAfter', message: 'Reassert after: invalid duration' });
  const rel = wp.relinquish === undefined ? [] : [].concat(wp.relinquish);
  if (rel.includes('never') && rel.length > 1) errors.push({ path: 'relinquish', message: 'Relinquish: "never" cannot be combined with other options' });
  return errors;
}

/** Roles a protocol defines, from a list-protocols entry or a definition. */
export function protocolRoles(p) {
  if (!p) return [];
  if (Array.isArray(p.roles)) return p.roles;
  if (p.roles && typeof p.roles === 'object') return Object.keys(p.roles).filter((r) => r === 'host' || r === 'edge');
  if (p.definition) return protocolRoles(p.definition);
  return [];
}

export function protocolParameters(p) {
  if (!p) return [];
  return p.parameters || p.definition?.parameters || [];
}

/** Does the chosen role define inbound routes? Used to warn about readOnly. */
export function roleHasInbound(p, role) {
  const r = p?.definition?.roles?.[role] || p?.roleInfo?.[role];
  if (!r) return null;
  return Array.isArray(r.inbound) ? r.inbound.length > 0 : !!r.inbound;
}

export const DEFAULT_SELECT = { layer: 'model', query: { field: { property: 'equipRef', exists: true } } };

export const QUERY_HELP = `NF structured query (same JSON as POST /api/v1/point/query "structuredQuery").
Examples:
  {"field": {"property": "equipRef", "exists": true}}
  {"field": {"property": "class", "value": "supplyAirTemp"}}
  {"and": [{"field": {"property": "equipRef", "value": "AHU-1"}},
           {"field": {"property": "markers", "value": "sensor"}}]}
  {"or": [ … ]}   {"not": { … }}
"layer" picks the attribute layer the query runs against (usually "model").`;

export function newIntegration(id) {
  return {
    id,
    name: id,
    enabled: false,
    protocol: { id: '', version: '' },
    role: '',
    connection: '',
    params: {},
    select: structuredClone(DEFAULT_SELECT),
    readOnly: false,
    writePolicy: {},
    mapping: { assets: [], pointTemplates: [] },
    pinned: {},
    overrides: {},
    validate: 'warn',
  };
}

/** Basic checks before saving an integration. */
export function validateIntegration(it, { protocols = [], connections = [] } = {}) {
  const errors = [];
  if (!it.id || !/^[a-z0-9][a-z0-9_-]*$/.test(it.id)) errors.push({ path: 'id', message: 'ID must be lowercase letters, digits, - or _' });
  if (!it.protocol?.id) errors.push({ path: 'protocol', message: 'Choose a protocol' });
  if (!it.role) errors.push({ path: 'role', message: 'Choose a role' });
  if (!it.connection) errors.push({ path: 'connection', message: 'Choose a connection' });
  if (it.connection && connections.length && !connections.some((c) => c.id === it.connection)) errors.push({ path: 'connection', message: `Connection "${it.connection}" does not exist` });
  const p = protocols.find((x) => x.id === it.protocol?.id);
  if (it.protocol?.id && protocols.length && !p) errors.push({ path: 'protocol', message: `Protocol "${it.protocol.id}" is not in the library` });
  if (p && it.role) {
    const roles = protocolRoles(p);
    if (roles.length && !roles.includes(it.role)) errors.push({ path: 'role', message: `Protocol ${p.id} has no ${it.role} role` });
  }
  if (it.select && it.select.query !== undefined && (typeof it.select.query !== 'object' || it.select.query === null)) {
    errors.push({ path: 'select.query', message: 'Point selection must be a JSON object' });
  }
  errors.push(...validateWritePolicy(it.writePolicy).map((e) => ({ ...e, path: 'writePolicy.' + e.path })));
  return errors;
}

/** Normalise pinned names to rows [{key, name, uuid?, since?}] from an object or array. */
export function pinnedRows(pinned) {
  if (!pinned) return [];
  if (Array.isArray(pinned)) return pinned.map((r) => ({ key: r.uuid || r.key, name: r.name ?? r.externalName, since: r.since ?? r.ts }));
  return Object.entries(pinned).map(([key, v]) => (v && typeof v === 'object'
    ? { key, name: v.name ?? v.externalName, since: v.since ?? v.ts }
    : { key, name: v }));
}
