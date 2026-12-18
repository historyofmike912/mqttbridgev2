// Pure helpers for the Editor tab (pages/editor.mjs): text edits, check results, save rules.
// No DOM access, so they are unit-tested in test/unit/ui-editor.test.js.

/** Offset of the start of a 1-based line. */
export function offsetOfLine(text, line) {
  let off = 0;
  for (let n = 1; n < line; n++) {
    const i = text.indexOf('\n', off);
    if (i < 0) return text.length;
    off = i + 1;
  }
  return off;
}

/** 1-based line of an offset. */
export function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * Indent (or with `dedent`, unindent) every line touched by the selection by two spaces.
 * @returns {{text: string, start: number, end: number}} the new text and selection
 */
export function indentLines(text, start, end, dedent = false) {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const toNl = text.indexOf('\n', end > start && text[end - 1] === '\n' ? end - 1 : end);
  const to = toNl < 0 ? text.length : toNl;
  const lines = text.slice(from, to).split('\n');
  let first = 0;
  let total = 0;
  const changed = lines.map((l, i) => {
    let d;
    let out;
    if (dedent) {
      const n = l.startsWith('  ') ? 2 : l.startsWith(' ') ? 1 : 0;
      out = l.slice(n);
      d = -n;
    } else {
      out = `  ${l}`;
      d = 2;
    }
    if (i === 0) first = d;
    total += d;
    return out;
  });
  const next = text.slice(0, from) + changed.join('\n') + text.slice(to);
  return { text: next, start: Math.max(from, start + first), end: Math.max(from, end + total) };
}

/** Indentation for a new line after `line`: the same, plus two after a line ending in `:` (or `- key:`). */
export function newLineIndent(line) {
  const base = line.match(/^\s*/)[0];
  const dash = line.slice(base.length).match(/^(-\s+)+/);
  const body = line.replace(/\s+#.*$/, '').trimEnd();
  const listItem = dash ? ' '.repeat(dash[0].length) : '';
  if (/:$/.test(body) || /:\s*[|>][-+]?\d*$/.test(body)) return base + listItem + '  ';
  return base + listItem;
}

/**
 * Give a copy of a library protocol its own id, so saving does not replace the original:
 * the first `id:` under `metadata:` becomes `newId`. Returns the text unchanged when not found.
 */
export function renameCopy(text, newId) {
  const lines = String(text).split('\n');
  const m = lines.findIndex((l) => /^metadata:\s*(#.*)?$/.test(l));
  if (m >= 0) {
    for (let i = m + 1; i < lines.length && /^(\s|$)/.test(lines[i]); i++) {
      const r = lines[i].match(/^(\s+id:\s*)(["']?)[\w.-]+\2(\s*(#.*)?)$/);
      if (r) { lines[i] = `${r[1]}${newId}${r[3]}`; return lines.join('\n'); }
    }
    return text;
  }
  // flow style: metadata: {id: x, …}
  const f = lines.findIndex((l) => /^metadata:\s*\{/.test(l));
  if (f >= 0) {
    lines[f] = lines[f].replace(/(\bid:\s*)(["']?)[\w.-]+\2/, `$1${newId}`);
    return lines.join('\n');
  }
  return text;
}

/** A free id for a copy: `<id>-custom`, `<id>-custom-2`, … */
export function copyId(id, taken = []) {
  const used = new Set(taken);
  let n = 1;
  let next = `${id}-custom`;
  while (used.has(next)) next = `${id}-custom-${++n}`;
  return next;
}

/** File name the draft is saved under in local/protocols/ (same rule as import-protocol). */
export function draftFileName(meta) {
  const id = meta && meta.id;
  const version = meta && meta.version;
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(String(id))) return null;
  if (version === undefined || version === null || !/^[0-9A-Za-z.+-]+$/.test(String(version))) return null;
  return `${id}-${version}.yaml`;
}

/**
 * Problems from a check-draft result, errors first, then failing fixtures, then warnings; each
 * with `line` when known.
 * @returns {{level: 'error'|'fail'|'warn', path?: string, message: string, line?: number, fixture?: string}[]}
 */
export function problemsOf(result) {
  if (!result) return [];
  const out = [];
  for (const e of result.errors || []) out.push({ level: 'error', path: e.path, message: e.message, line: e.line });
  for (const f of result.fixtures || []) {
    if (f.ok) continue;
    const why = [...(f.errors || []), ...(f.diff || [])].map((x) => (typeof x === 'string' ? x : x.message || JSON.stringify(x)));
    out.push({ level: 'fail', fixture: f.name, message: `fixture ${f.name}${f.inherited ? ' (inherited)' : ''} fails: ${why.join('; ') || 'no details'}`, line: f.line });
  }
  for (const w of result.warnings || []) out.push({ level: 'warn', path: w.path, message: w.message, line: w.line, code: w.code });
  return out;
}

/** Map of line → the worst level on it, for gutter markers. */
export function lineMarks(result) {
  const rank = { error: 3, fail: 2, warn: 1 };
  const marks = new Map();
  for (const p of problemsOf(result)) {
    if (!p.line) continue;
    const cur = marks.get(p.line);
    if (!cur || rank[p.level] > rank[cur]) marks.set(p.line, p.level);
  }
  return marks;
}

/** One-line status for the toolbar. @returns {{level: 'ok'|'warn'|'error', text: string}} */
export function summarize(result) {
  if (!result) return { level: 'muted', text: 'Not checked yet' };
  const errors = (result.errors || []).length;
  if (errors) return { level: 'error', text: `${errors} error${errors > 1 ? 's' : ''}` };
  const fx = result.fixtures || [];
  const failed = fx.filter((f) => !f.ok).length;
  const warns = (result.warnings || []).length;
  const fxText = fx.length ? `${fx.length - failed}/${fx.length} fixtures pass` : 'no fixtures';
  if (failed) return { level: 'error', text: `Valid · ${fxText}` };
  return { level: warns || !fx.length ? 'warn' : 'ok', text: `Valid · ${fxText}${warns ? ` · ${warns} warning${warns > 1 ? 's' : ''}` : ''}` };
}

/**
 * Why the draft cannot be saved yet, or null. Invalid drafts are not saved (the engine would
 * skip them), and a copy must not take the id and version of a bundled or example protocol.
 */
export function saveBlocker(result) {
  if (!result) return 'Wait for the check to finish.';
  if ((result.errors || []).length) return 'Fix the errors first: an invalid definition cannot be used by integrations.';
  if (!draftFileName(result.metadata)) return 'metadata.id (lowercase letters, digits, dashes) and metadata.version are required.';
  if ((result.warnings || []).some((w) => w.code === 'W_SHADOWS_LIBRARY')) return 'This id and version belong to a library protocol. Change metadata.id first.';
  return null;
}

/** Short text for what a fixture produced: outbound messages, inbound writes/points, host publishes. */
export function outputSections(actual) {
  if (!actual) return [];
  const out = [];
  for (const [i, m] of (actual.messages || []).entries()) out.push({ kind: 'message', title: m.topic || `(message ${i + 1})`, meta: [m.qos !== undefined ? `QoS ${m.qos}` : null, m.retain ? 'retained' : null, m.bytes !== undefined ? `${m.bytes} B` : null, m.valid === false ? 'invalid' : null].filter(Boolean), body: m.payload, issues: m.issues || [] });
  for (const p of actual.publishes || []) out.push({ kind: 'publish', title: p.topic, meta: [p.route ? `route ${p.route}` : null, p.qos !== undefined ? `QoS ${p.qos}` : null, p.retain ? 'retained' : null].filter(Boolean), body: p.payload });
  if (actual.matched) out.push({ kind: 'matched', title: actual.matched.length ? `matched ${actual.matched.join(', ')}` : 'no route matched', meta: [] });
  if ((actual.writes || []).length) out.push({ kind: 'writes', title: `${actual.writes.length} NF write${actual.writes.length > 1 ? 's' : ''}`, meta: [], body: actual.writes });
  if ((actual.points || []).length) out.push({ kind: 'points', title: `${actual.points.length} point${actual.points.length > 1 ? 's' : ''} ingested`, meta: [], body: actual.points });
  if ((actual.errors || []).length) out.push({ kind: 'errors', title: 'errors', meta: [], body: actual.errors.map((e) => e.message || e) });
  if ((actual.writeErrors || []).length) out.push({ kind: 'errors', title: 'write errors', meta: [], body: actual.writeErrors });
  return out;
}

/** A small starting point for a blank draft. */
export const BLANK_DRAFT = `apiVersion: nf.mqtt/v1
kind: ProtocolDefinition
metadata:
  id: my-protocol
  name: My protocol
  version: 1.0.0
  description: What this protocol sends, and to whom.

parameters:
  - {name: prefix, type: string, default: site, required: true, pattern: "^[^+#]+$"}

codecs:
  j: {type: json, nan: drop}

roles:
  edge:
    behaviors:
      scheduler:
        defaults: {full_every: 5m, cov: true}
    export:
      device: "{{ $slug($string($coalesce($attr(p, 'model.equipRef'), p.parentName, 'device'))) }}"
      name: "{{ $snake(p.name) }}"
      group: device
    outbound:
      - name: telemetry
        trigger: [interval, cov]
        topic: "{{ params.prefix }}/{{ group.device }}/telemetry"
        codec: j
        qos: 1
        payload:
          ts: "{{ $ts(now) }}"
          points:
            $eachMap: "{{ points }}"
            $as: p
            $key: "{{ p.externalName }}"
            $value: "{{ p.value }}"

fixtures:
  - name: telemetry
    role: edge
    route: telemetry
    context:
      group: {device: ahu-1}
      points:
        - {externalName: supply_air_temp, value: 13.4}
      now: 1728400000000
    expect:
      topic: site/ahu-1/telemetry
      payload: {ts: "2024-10-08T15:06:40.000Z", points: {supply_air_temp: 13.4}}
`;
