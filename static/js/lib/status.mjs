// Normalise `admin {action: status}` results into a stable shape for the UI. Pure.
// Tolerates engine.status() (internals §8) plus optional `messages` and `audit`/`writes` arrays.

import { toMs } from './format.mjs';

const arr = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.entries(v).map(([id, x]) => ({ id, ...x })) : []);

export const STATE_LEVEL = {
  connected: 'ok', running: 'ok', ok: 'ok', started: 'ok',
  connecting: 'warn', reconnecting: 'warn', starting: 'warn', degraded: 'warn', disabled: 'muted', stopped: 'muted', idle: 'muted',
  auth_failed: 'error', tls_error: 'error', error: 'error', failed: 'error', invalid: 'error', crashed: 'error',
};

export function stateLevel(state) {
  return STATE_LEVEL[String(state || '').toLowerCase()] || 'muted';
}

export function normaliseStatus(raw) {
  const r = raw || {};
  const connections = arr(r.connections).map((c) => ({
    id: c.id,
    name: c.name,
    provider: c.provider,
    state: c.state || c.status?.state || 'unknown',
    reason: c.reason ?? c.status?.reason ?? c.lastError ?? null,
    since: toMs(c.since ?? c.status?.since ?? c.connectedAt),
    received: c.received ?? c.msgsIn ?? c.stats?.received ?? 0,
    sent: c.sent ?? c.msgsOut ?? c.stats?.sent ?? 0,
    errors: c.errors ?? c.stats?.errors ?? 0,
    inflight: c.inflight ?? c.stats?.inflight,
    lastError: c.lastError ?? c.stats?.lastError ?? null,
    credentialExpiresAt: toMs(c.credentialExpiresAt ?? c.status?.credentialExpiresAt),
    integrations: c.integrations || [],
  }));
  const integrations = arr(r.integrations).map((i) => ({
    id: i.id,
    name: i.name,
    state: i.state || (i.enabled === false ? 'disabled' : 'unknown'),
    role: i.role,
    protocol: typeof i.protocol === 'object' ? i.protocol?.id : i.protocol,
    connection: i.connection,
    points: i.points ?? i.pointCount ?? 0,
    lastPublish: toMs(i.lastPublish ?? i.lastPublishAt),
    lastInbound: toMs(i.lastInbound ?? i.lastReceiveAt),
    published: i.published ?? i.sent ?? 0,
    received: i.received ?? 0,
    errors: i.errors ?? 0,
    lastError: i.lastError ?? null,
    behaviors: i.behaviors || {},
  }));
  const messages = arr(r.messages || r.recent || r.log).map((m) => ({
    ts: toMs(m.ts ?? m.time),
    dir: m.dir || m.direction || (m.inbound ? 'in' : 'out'),
    topic: m.topic || '',
    integration: m.integration,
    connection: m.connection,
    bytes: m.bytes ?? m.size,
    qos: m.qos,
    retain: m.retain,
    payload: m.payload ?? m.preview,
    error: m.error,
  })).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const audit = arr(r.audit || r.writes || r.writeback).map((w) => {
    const command = w.command ?? w.commandId;
    return {
      ts: toMs(w.ts ?? w.time),
      integration: w.integration,
      action: w.action,
      device: w.device,
      point: w.point ?? w.name ?? w.target,
      uuid: w.uuid,
      value: w.value,
      priority: w.priority,
      command,
      // writeback audit entries carry the outcome as `result`
      value_state: w.value_state ?? w.valueState ?? w.state ?? (VALUE_STATES.has(w.result) ? w.result : w.action === 'refused' ? 'refused' : undefined),
      message: textOf(w.message ?? w.error) || auditActionText(w, command),
    };
  }).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return { connections, integrations, messages, audit, engine: r.engine || null, ts: toMs(r.ts) };
}

/** UDMI value_state → badge level. */
const VALUE_STATES = new Set(['applied', 'updating', 'overridden', 'invalid', 'failure']);

/** An error may arrive as an object ({message, error: {...}}): show its text. */
function textOf(m) {
  if (m === undefined || m === null || m === '') return '';
  if (typeof m === 'string') return m;
  if (typeof m === 'object') {
    if (typeof m.message === 'string' && m.message) return m.message;
    if (m.error) return textOf(m.error);
  }
  return JSON.stringify(m);
}

/** What an audit entry without a message records (lib/behaviors/writeback.js addAudit actions). */
export function auditActionText(w, command = w.command ?? w.commandId) {
  const cmd = command !== undefined && command !== null && command !== '' ? `command ${command}` : 'command';
  const until = w.expiresAt ? `, expires ${new Date(toMs(w.expiresAt)).toLocaleTimeString()}` : '';
  const ctx = w.context ? ` (${w.context})` : '';
  switch (w.action) {
    case 'context_started': return `${cmd} started${ctx}${until}`;
    case 'context_adopted': return `${cmd} adopted after a restart${ctx}${until}`;
    case 'expired': return `${cmd} expired: write released`;
    case 'released': return `write released${w.reason ? ` (${w.reason})` : ''}`;
    case 'release_all': return `all writes released${w.reason ? ` (${w.reason})` : ''}`;
    case 'relinquish': return `relinquished${w.reason ? ` (${w.reason})` : ''}`;
    case 'local_override': return 'local override: the broker write yields';
    case 'override_ended': return 'local override ended';
    case 'reassert': return 'reasserted after a local override';
    case 'delivery': return `NF delivery update: ${w.result || ''}`.trim();
    case 'refused': return 'refused';
    case 'enabled': return 'broker writes enabled';
    case 'disabled': return 'broker writes disabled';
    case 'reconnected_before_release': return 'reconnected before the release';
    default: return w.action ? String(w.action).replace(/_/g, ' ') : '';
  }
}

export function valueStateLevel(vs) {
  switch (String(vs || '').toLowerCase()) {
    case 'applied': return 'ok';
    case 'updating': return 'warn';
    case 'overridden': return 'warn';
    case 'invalid':
    case 'failure':
    case 'failed':
    case 'refused': return 'error';
    default: return 'muted';
  }
}
