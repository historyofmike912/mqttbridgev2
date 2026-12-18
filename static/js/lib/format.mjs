// Formatting helpers (time, durations, bytes, base64). Pure: no DOM access.

/** Accepts epoch ms, epoch s, ISO strings, or protobuf JSON timestamps; returns epoch ms or null. */
export function toMs(ts) {
  if (ts === null || ts === undefined || ts === '') return null;
  if (typeof ts === 'number') return ts < 1e11 ? ts * 1000 : ts;
  if (typeof ts === 'object' && ts.seconds !== undefined) {
    return Number(ts.seconds) * 1000 + Math.floor(Number(ts.nanos || 0) / 1e6);
  }
  if (typeof ts === 'string' && /^\d+(\.\d+)?$/.test(ts)) return toMs(Number(ts));
  const t = Date.parse(ts);
  return Number.isNaN(t) ? null : t;
}

/** "3s ago", "in 5m", "2d ago". */
export function relTime(ts, now = Date.now()) {
  const t = toMs(ts);
  if (t === null) return '—';
  const d = t - now;
  const a = Math.abs(d);
  let s;
  if (a < 1000) return 'just now';
  if (a < 60e3) s = `${Math.round(a / 1e3)}s`;
  else if (a < 3600e3) s = `${Math.round(a / 60e3)}m`;
  else if (a < 86400e3) s = `${Math.round(a / 3600e3)}h`;
  else s = `${Math.round(a / 86400e3)}d`;
  return d < 0 ? `${s} ago` : `in ${s}`;
}

/** Local "YYYY-MM-DD HH:MM:SS". */
export function fmtTime(ts) {
  const t = toMs(ts);
  if (t === null) return '—';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const UNITS = { ms: 1, s: 1000, m: 60e3, h: 3600e3, d: 86400e3 };

/**
 * Parse a duration (format §2): "500ms", "30s", "5m", "1h", "1h30m", or a number of seconds.
 * @returns {number|null} milliseconds, or null when invalid
 */
export function parseDuration(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v * 1000 : null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let total = 0;
  let consumed = 0;
  let m;
  while ((m = re.exec(s))) {
    total += Number(m[1]) * UNITS[m[2]];
    consumed += m[0].length;
  }
  return consumed === s.length && consumed > 0 ? total : null;
}

/** Format milliseconds as a compact duration: 90000 -> "1m30s". */
export function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '';
  if (ms === 0) return '0s';
  if (ms < 1000) return `${ms}ms`;
  let rest = Math.round(ms / 1000);
  const parts = [];
  for (const [u, n] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) {
    if (rest >= n) { parts.push(`${Math.floor(rest / n)}${u}`); rest %= n; }
  }
  return parts.join('');
}

/**
 * Credential expiry classification.
 * @returns {{level: 'none'|'ok'|'warn'|'expired', text: string}}
 */
export function expiryStatus(ts, now = Date.now(), warnMs = 7 * 86400e3) {
  const t = toMs(ts);
  if (t === null) return { level: 'none', text: '—' };
  if (t <= now) return { level: 'expired', text: `expired ${relTime(t, now)}` };
  if (t - now < warnMs) return { level: 'warn', text: `expires ${relTime(t, now)}` };
  return { level: 'ok', text: `expires ${relTime(t, now)}` };
}

export function fmtBytes(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  n = Number(n);
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

export function fmtNumber(n) {
  if (n === null || n === undefined || n === '') return '—';
  const x = Number(n);
  return Number.isFinite(x) ? x.toLocaleString('en-US') : String(n);
}

/** UTF-8 string -> base64. */
export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str));
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** base64 -> UTF-8 string. */
export function base64ToUtf8(b64) {
  const bin = atob(String(b64 || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Pretty-print a payload that may be JSON text, an object, or {base64}. */
export function prettyPayload(p) {
  if (p === undefined) return '';
  if (typeof p === 'string') {
    try { return JSON.stringify(JSON.parse(p), null, 2); } catch { return p; }
  }
  return JSON.stringify(p, null, 2);
}

/** A safe identifier for config files: ^[a-z0-9][a-z0-9-_]*$ */
export function slugId(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|-+$/g, '')
    .slice(0, 64);
}

export function isValidId(s) {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(s ?? ''));
}
