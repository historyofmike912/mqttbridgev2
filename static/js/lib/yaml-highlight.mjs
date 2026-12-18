// Minimal YAML syntax highlighter -> HTML string. Pure: no DOM access.
// Token classes: y-key y-str y-num y-bool y-com y-tpl y-punct y-anchor y-doc y-block

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const span = (cls, text) => `<span class="${cls}">${escapeHtml(text)}</span>`;

/** Highlight `{{ … }}` template expressions inside an already-classified string. */
function withTemplates(cls, text) {
  if (!text.includes('{{')) return span(cls, text);
  let out = '';
  let rest = text;
  while (rest.length) {
    const a = rest.indexOf('{{');
    if (a < 0) { out += span(cls, rest); break; }
    const b = rest.indexOf('}}', a + 2);
    if (b < 0) { out += span(cls, rest); break; }
    if (a > 0) out += span(cls, rest.slice(0, a));
    out += span('y-tpl', rest.slice(a, b + 2));
    rest = rest.slice(b + 2);
  }
  return out;
}

/** Index of a `#` comment start outside quotes, or -1. */
export function commentIndex(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\' && q === '"') { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return i;
  }
  return -1;
}

function scalar(text) {
  if (text === '') return '';
  const lead = text.match(/^\s*/)[0];
  const trail = text.match(/\s*$/)[0];
  const core = text.slice(lead.length, text.length - trail.length);
  let html;
  if (/^(true|false|yes|no|on|off|null|~)$/i.test(core)) html = span('y-bool', core);
  else if (/^[-+]?(\d[\d_]*(\.\d*)?([eE][-+]?\d+)?|\.\d+|0x[0-9a-fA-F]+|\.inf|\.nan)$/.test(core)) html = span('y-num', core);
  else if (/^[|>][-+]?\d*$/.test(core)) html = span('y-block', core);
  else if (/^[&*][\w-]+/.test(core)) html = span('y-anchor', core);
  else if (/^["']/.test(core)) html = withTemplates('y-str', core);
  else if (/^[[{]/.test(core)) html = flow(core);
  else html = withTemplates('y-str', core);
  return escapeHtml(lead) + html + escapeHtml(trail);
}

/** Flow collections: highlight punctuation and nested scalars roughly. */
function flow(text) {
  let out = '';
  let buf = '';
  let q = null;
  let tpl = 0;
  const flush = () => {
    if (!buf) return;
    const m = buf.match(/^(\s*)([^:]+?)(\s*:\s)(.*)$/s);
    if (m) {
      out += escapeHtml(m[1]) + span('y-key', m[2]) + span('y-punct', m[3]) + scalar(m[4]);
    } else out += scalar(buf);
    buf = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { buf += c; if (c === q) q = null; continue; }
    if (text.startsWith('{{', i)) { tpl++; buf += '{{'; i++; continue; }
    if (tpl && text.startsWith('}}', i)) { tpl--; buf += '}}'; i++; continue; }
    if (tpl) { buf += c; continue; }
    if (c === '"' || c === "'") { q = c; buf += c; continue; }
    if ('{}[],'.includes(c)) { flush(); out += span('y-punct', c); continue; }
    buf += c;
  }
  flush();
  return out;
}

/** Find the `key:` separator (colon followed by space/EOL) outside quotes and templates. */
export function keySplit(text) {
  let q = null;
  let tpl = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === q) q = null; continue; }
    if (text.startsWith('{{', i)) { tpl++; i++; continue; }
    if (tpl && text.startsWith('}}', i)) { tpl--; i++; continue; }
    if (tpl) continue;
    if ((c === '"' || c === "'") && i === 0) { q = c; continue; }
    if (c === '{' || c === '[') return -1;
    if (c === ':' && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) return i;
  }
  return -1;
}

function highlightLine(line, state) {
  // inside a block scalar: everything indented deeper is a string
  if (state.block !== null) {
    const ind = line.match(/^\s*/)[0].length;
    if (line.trim() === '' || ind > state.block) return withTemplates('y-str', line);
    state.block = null;
  }
  if (/^(---|\.\.\.)\s*$/.test(line)) return span('y-doc', line);
  const ci = commentIndex(line);
  let body = ci >= 0 ? line.slice(0, ci) : line;
  const comment = ci >= 0 ? line.slice(ci) : '';
  let out = '';
  const indentM = body.match(/^(\s*)((?:-\s+)*)/);
  const indent = indentM[1];
  const dashes = indentM[2];
  out += escapeHtml(indent);
  if (dashes) out += span('y-punct', dashes);
  body = body.slice(indent.length + dashes.length);
  const k = keySplit(body);
  let valuePart = body;
  if (k >= 0) {
    out += withTemplates('y-key', body.slice(0, k)) + span('y-punct', ':');
    valuePart = body.slice(k + 1);
  }
  if (/^\s*[|>][-+]?\d*\s*$/.test(valuePart)) {
    state.block = indent.length + dashes.length;
  }
  out += scalar(valuePart);
  if (comment) out += span('y-com', comment);
  return out;
}

/**
 * @param {string} yaml
 * @returns {string} HTML (escaped), one line per input line joined with \n
 */
export function highlightYaml(yaml) {
  const state = { block: null };
  return String(yaml ?? '').split(/\r?\n/).map((l) => highlightLine(l, state)).join('\n');
}

/** Highlight JSON (pretty-printed text) with the same classes. */
export function highlightJson(text) {
  return escapeHtml(String(text ?? '')).replace(
    /(&quot;(?:\\.|[^\\&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/g,
    (m, str, colon, lit, num) => {
      if (str) return colon ? `<span class="y-key">${str}</span>${colon}` : `<span class="y-str">${str}</span>`;
      if (lit) return `<span class="y-bool">${lit}</span>`;
      if (num) return `<span class="y-num">${num}</span>`;
      return m;
    },
  );
}
