'use strict';
/**
 * Render behavior option values that are templates over the integration's static context
 * ({params, integration, conn, site}) before the behavior's create() runs. This lets any behavior
 * option take `{{ params.x }}` (e.g. scheduler `full_every: "{{ params.sample_rate }}"`).
 *
 * Only strings whose expressions reference nothing but params / integration / conn / site (and
 * $functions) are rendered. Strings that use per-message variables (`device`, `writes`, `msg`, …)
 * are left alone for the behavior to evaluate later. An option that is exactly
 * `{{ params.<duration param> }}` renders to "<ms>ms", so it still reads as a duration (a bare
 * number would mean seconds to behaviors).
 */
const STATIC_ROOTS = new Set(['params', 'integration', 'conn', 'site']);
const KEYWORDS = new Set(['and', 'or', 'in', 'true', 'false', 'null', 'function']);
const EXPR_RE = /\{\{([\s\S]*?)\}\}/g;

/** Free path roots of a JSONata snippet (identifiers not after `.`/`$`, outside string literals). @param {string} src */
function roots(src) {
  const code = src.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`/g, '""');
  const out = new Set();
  const re = /([.$]?)([A-Za-z_][A-Za-z0-9_]*)/g;
  let m;
  while ((m = re.exec(code))) {
    if (m[1]) continue;
    const prev = code[m.index - 1];
    if (prev && /[A-Za-z0-9_.$]/.test(prev)) continue;
    // object keys `{ name: … }` are not references
    const rest = code.slice(re.lastIndex);
    if (/^\s*:/.test(rest) && /[{,]\s*$/.test(code.slice(0, m.index))) continue;
    if (KEYWORDS.has(m[2])) continue;
    out.add(m[2]);
  }
  return out;
}

/** @param {string} s */
function isStaticTemplate(s) {
  const parts = [...s.matchAll(EXPR_RE)];
  if (!parts.length) return false;
  return parts.every((p) => [...roots(p[1])].every((r) => STATIC_ROOTS.has(r)));
}

/**
 * @param {any} options
 * @param {{ctx: any, compile: (s: string) => {evaluate(c: any): Promise<any>}, parameters?: any[]}} env
 * @returns {Promise<any>}
 */
async function renderBehaviorOptions(options, env) {
  const durationParams = new Set((env.parameters || []).filter((p) => p && p.type === 'duration').map((p) => p.name));
  const walk = async (v) => {
    if (typeof v === 'string') {
      if (!v.includes('{{') || !isStaticTemplate(v)) return v;
      const out = await env.compile(v).evaluate(env.ctx);
      const m = /^\s*\{\{\s*params\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/.exec(v);
      if (m && durationParams.has(m[1]) && typeof out === 'number') return `${out}ms`;
      return out;
    }
    if (Array.isArray(v)) return Promise.all(v.map(walk));
    if (v && typeof v === 'object' && !Buffer.isBuffer(v)) {
      const o = {};
      for (const [k, x] of Object.entries(v)) {
        const r = await walk(x);
        if (r !== undefined) o[k] = r;
      }
      return o;
    }
    return v;
  };
  return walk(options);
}

module.exports = { renderBehaviorOptions, isStaticTemplate };
