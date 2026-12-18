'use strict';

/**
 * Topic patterns and publish topics (docs/protocol-format.md §5.5,
 * docs/internals.md §2).
 *
 *   compilePattern('{ns}/{group}/{type:NDATA|DDATA}/{node}/{device?}') -> Pattern
 *   await renderTopic(compiledOrString, ctx, opts) -> string
 *   filtersFor([pattern, ...]) -> ['spBv1.0/+/+/+/#']
 *   dedupeFilters(['a/+', 'a/#']) -> ['a/#']
 *
 * `{{ expr }}` segments in patterns are rendered once at start. Because
 * JSONata is async, either use `compilePatternAsync(pattern, ctx)`, pass the
 * rendered values in `opts.literals`, or pass `opts.context` (sync; simple
 * dotted paths such as `params.group_id` / `$params.group_id` only).
 */

const { compileValue, parseInterpolation } = require('../template');

const MAX_TOPIC_BYTES = 65535;
const AWS_MAX_BYTES = 256;
const AWS_MAX_SLASHES = 7;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function topicError(message, fields) {
  const e = /** @type {any} */ (new Error(message));
  e.code = 'E_TOPIC';
  Object.assign(e, fields);
  return e;
}

// ------------------------------------------------------------------ validation

/**
 * Check a concrete topic or a filter against the MQTT (and optionally AWS) rules.
 * @param {string} topic
 * @param {import('../types').TopicOptions & {filter?: boolean}} [opts]
 *   filter: validate as a subscription filter (wildcards allowed in whole levels)
 * @returns {string} the topic
 */
function validateTopic(topic, opts = {}) {
  if (typeof topic !== 'string') throw topicError(`topic must be a string, got ${typeof topic}`, { topic });
  if (topic.length === 0) throw topicError('topic must not be empty', { topic });
  if (topic.includes('\u0000')) throw topicError('topic must not contain U+0000', { topic });
  const bytes = Buffer.byteLength(topic, 'utf8');
  const max = opts.maxBytes || MAX_TOPIC_BYTES;
  if (bytes > max) throw topicError(`topic is ${bytes} bytes; the limit is ${max}`, { topic });
  if (opts.filter) {
    const levels = topic.split('/');
    levels.forEach((l, i) => {
      if (l.includes('#') && (l !== '#' || i !== levels.length - 1)) throw topicError(`"#" must be the whole last level in filter "${topic}"`, { topic });
      if (l.includes('+') && l !== '+') throw topicError(`"+" must be a whole level in filter "${topic}"`, { topic });
    });
  } else if (/[+#]/.test(topic)) {
    throw topicError(`publish topic "${topic}" must not contain "+" or "#"`, { topic });
  }
  if (opts.aws) {
    if (bytes > AWS_MAX_BYTES) throw topicError(`topic is ${bytes} bytes; AWS IoT allows ${AWS_MAX_BYTES}`, { topic });
    // Reserved $aws/ topics do not count toward the slash limit.
    if (!topic.startsWith('$aws/')) {
      const slashes = (topic.match(/\//g) || []).length;
      if (slashes > AWS_MAX_SLASHES) throw topicError(`topic has ${slashes} "/"; AWS IoT allows ${AWS_MAX_SLASHES}`, { topic });
    }
  }
  return topic;
}

// ------------------------------------------------------------------ patterns

/**
 * Sync evaluation of a simple dotted path (`params.x`, `$params.x`,
 * `integration.id`) against a context. Returns undefined if unsupported.
 */
function simplePath(expr, ctx) {
  const m = /^\$?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/.exec(expr.trim());
  if (!m || !ctx) return { ok: false };
  let v = ctx;
  for (const k of m[1].split('.')) {
    if (v == null || typeof v !== 'object') return { ok: true, value: undefined };
    v = v[k];
  }
  return { ok: true, value: v };
}

function literalValue(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * Replace every `{{ expr }}` in a pattern with its literal value.
 * @param {string} pattern
 * @param {{literals?: Object<string, any>|any[], context?: object}} opts
 */
function substituteLiterals(pattern, opts) {
  if (!pattern.includes('{{')) return pattern;
  const { parts } = parseInterpolation(pattern, `topic ${JSON.stringify(pattern)}`);
  let n = 0;
  return parts.map((p) => {
    if ('lit' in p) return p.lit;
    const idx = n++;
    const lits = opts.literals;
    if (Array.isArray(lits) && idx < lits.length) return literalValue(lits[idx]);
    if (lits && !Array.isArray(lits) && Object.prototype.hasOwnProperty.call(lits, p.expr)) return literalValue(lits[p.expr]);
    const sp = simplePath(p.expr, opts.context);
    if (sp.ok) {
      if (sp.value === undefined) throw topicError(`{{ ${p.expr} }} in pattern "${pattern}" is undefined`, { pattern, expr: p.expr });
      return literalValue(sp.value);
    }
    throw topicError(`{{ ${p.expr} }} in pattern "${pattern}" needs a value: use compilePatternAsync or opts.literals`, { pattern, expr: p.expr });
  }).join('');
}

/**
 * Parse one level of a pattern.
 * @returns {import('../types').PatternSegment}
 */
function parseSegment(seg, pattern) {
  if (!seg.includes('{') && !seg.includes('}')) {
    if (/[+#]/.test(seg)) throw topicError(`pattern "${pattern}": literal level "${seg}" contains a wildcard; use {name}`, { pattern });
    return { kind: 'literal', value: seg };
  }
  const m = /^\{([^{}]*)\}$/.exec(seg);
  if (!m) throw topicError(`pattern "${pattern}": "${seg}" — a placeholder must be a whole level`, { pattern });
  const body = m[1].trim();
  let r;
  if ((r = /^([A-Za-z_][A-Za-z0-9_]*)\.\.\.$/.exec(body))) return { kind: 'rest', name: r[1] };
  if ((r = /^([A-Za-z_][A-Za-z0-9_]*)\?$/.exec(body))) return { kind: 'optional', name: r[1] };
  if ((r = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/.exec(body))) {
    const values = r[2].split('|').map((s) => s.trim());
    if (values.some((v) => v === '' || /[+#/]/.test(v))) throw topicError(`pattern "${pattern}": bad enum in "${seg}"`, { pattern });
    return { kind: 'enum', name: r[1], values };
  }
  if (NAME.test(body)) return { kind: 'one', name: body };
  throw topicError(`pattern "${pattern}": bad placeholder "${seg}"`, { pattern });
}

/**
 * Compile an inbound topic pattern.
 * @param {string} pattern
 * @param {{literals?: Object<string, any>|any[], context?: object} & import('../types').TopicOptions} [opts]
 * @returns {import('../types').Pattern}
 */
function compilePattern(pattern, opts = {}) {
  if (typeof pattern !== 'string' || pattern === '') throw topicError('pattern must be a non-empty string', { pattern });
  const expanded = substituteLiterals(pattern, opts);
  const segments = expanded.split('/').map((s) => parseSegment(s, pattern));

  const names = [];
  let tailStart = segments.length; // first optional/rest segment
  segments.forEach((s, i) => {
    if (s.name) {
      if (names.includes(s.name)) throw topicError(`pattern "${pattern}": duplicate capture {${s.name}}`, { pattern });
      names.push(s.name);
    }
    if ((s.kind === 'optional' || s.kind === 'rest') && tailStart === segments.length) tailStart = i;
  });
  for (let i = tailStart; i < segments.length; i++) {
    const s = segments[i];
    if (s.kind === 'rest' && i !== segments.length - 1) throw topicError(`pattern "${pattern}": {${s.name}...} must be the last level`, { pattern });
    if (s.kind !== 'optional' && s.kind !== 'rest') throw topicError(`pattern "${pattern}": {name?} levels must come last`, { pattern });
  }

  const head = segments.slice(0, tailStart);
  const tail = segments.slice(tailStart);
  const optionals = tail.filter((s) => s.kind === 'optional');
  const rest = tail.find((s) => s.kind === 'rest') || null;

  const filterLevels = head.map((s) => (s.kind === 'literal' ? s.value : '+'));
  if (tail.length) filterLevels.push('#');
  const filter = filterLevels.join('/');
  validateTopic(filter, { ...opts, filter: true });

  /** @param {string} topic */
  function match(topic) {
    if (typeof topic !== 'string') return null;
    const levels = topic.split('/');
    if (levels.length < head.length) return null;
    /** @type {Object<string, string>} */
    const out = {};
    for (let i = 0; i < head.length; i++) {
      const s = head[i];
      const l = levels[i];
      if (s.kind === 'literal') { if (l !== s.value) return null; }
      else if (s.kind === 'enum') { if (!s.values.includes(l)) return null; out[s.name] = l; }
      else out[s.name] = l;
    }
    // MQTT wildcards do not match $-topics at the first level.
    if (head.length && head[0].kind !== 'literal' && levels[0].startsWith('$')) return null;
    if (!head.length && levels[0].startsWith('$')) return null;
    const extra = levels.slice(head.length);
    if (!rest && extra.length > optionals.length) return null;
    optionals.forEach((s, i) => { out[s.name] = i < extra.length ? extra[i] : ''; });
    if (rest) out[rest.name] = extra.slice(optionals.length).join('/');
    return out;
  }

  /** @param {Object<string, string>} captures */
  function format(captures = {}) {
    const levels = head.map((s) => {
      if (s.kind === 'literal') return s.value;
      const v = captures[s.name];
      if (v === undefined || v === null) throw topicError(`format "${pattern}": missing {${s.name}}`, { pattern });
      if (s.kind === 'enum' && !s.values.includes(String(v))) throw topicError(`format "${pattern}": {${s.name}} must be one of ${s.values.join('|')}`, { pattern });
      return String(v);
    });
    const tailLevels = [];
    for (const s of optionals) {
      const v = captures[s.name];
      if (v === undefined || v === null || v === '') break;
      tailLevels.push(String(v));
    }
    if (rest && tailLevels.length === optionals.length) {
      const v = captures[rest.name];
      if (v !== undefined && v !== null && v !== '') tailLevels.push(String(v));
    }
    const topic = levels.concat(tailLevels).join('/');
    return validateTopic(topic, opts);
  }

  return { source: pattern, expanded, filter, names, segments, match, format };
}

/**
 * Several compiled patterns acting as one (an inbound route with a list of topics): `match`
 * returns the captures of the first pattern that matches, in list order, and `filters` holds one
 * subscription filter per pattern (deduplicated). A single pattern is returned unchanged.
 * Used where one route must accept topics of different depths, e.g. a topic whose optional
 * middle levels are dropped when empty.
 * @param {import('../types').Pattern[]} patterns
 * @returns {import('../types').Pattern}
 */
function combinePatterns(patterns) {
  if (!Array.isArray(patterns) || !patterns.length) throw topicError('combinePatterns needs at least one pattern');
  if (patterns.length === 1) return patterns[0];
  const filters = dedupeFilters(patterns.map((p) => p.filter));
  return {
    source: patterns.map((p) => p.source).join(' | '),
    expanded: patterns.map((p) => p.expanded).join(' | '),
    filter: filters[0],
    filters,
    names: [...new Set(patterns.flatMap((p) => p.names || []))],
    segments: patterns[0].segments,
    patterns,
    match(topic) {
      for (const p of patterns) {
        const t = p.match(topic);
        if (t) return t;
      }
      return null;
    },
    format(captures = {}) {
      let first;
      for (const p of patterns) {
        try { return p.format(captures); } catch (e) { if (!first) first = e; }
      }
      throw first;
    },
  };
}

/**
 * Render the `{{ }}` parts of a pattern with JSONata against `ctx`
 * (normally `{params, integration, conn}`), then compile it.
 * @param {string} pattern
 * @param {object} ctx
 * @param {import('../types').TopicOptions} [opts]
 * @returns {Promise<import('../types').Pattern>}
 */
async function compilePatternAsync(pattern, ctx, opts = {}) {
  if (typeof pattern !== 'string' || !pattern.includes('{{')) return compilePattern(pattern, opts);
  const { parts } = parseInterpolation(pattern, `topic ${JSON.stringify(pattern)}`);
  const literals = [];
  for (const p of parts) {
    if (!('expr' in p)) continue;
    const v = await compileValue(`{{ ${p.expr} }}`, { path: `topic ${JSON.stringify(pattern)}` }).evaluate(ctx);
    if (v === undefined) throw topicError(`{{ ${p.expr} }} in pattern "${pattern}" is undefined`, { pattern, expr: p.expr });
    literals.push(v);
  }
  return compilePattern(pattern, { ...opts, literals });
}

// ------------------------------------------------------------------ publish topics

/**
 * Render a publish topic and validate it.
 * @param {import('../types').Compiled|string} compiled a compileValue result, or a template string
 * @param {object} ctx
 * @param {import('../types').TopicOptions} [opts]
 * @returns {Promise<string>}
 */
async function renderTopic(compiled, ctx, opts = {}) {
  const c = typeof compiled === 'string' ? compileValue(compiled) : compiled;
  if (!c || typeof c.evaluate !== 'function') throw topicError('renderTopic needs a compiled value or a string');
  const v = await c.evaluate(ctx);
  if (v === undefined || v === null) throw topicError(`topic ${JSON.stringify(c.source)} rendered to ${v}`, { template: c.source });
  const topic = typeof v === 'string' ? v : String(v);
  return validateTopic(topic, opts);
}

// ------------------------------------------------------------------ filters

/**
 * True when every topic matched by filter `b` is also matched by filter `a`.
 * @param {string} a
 * @param {string} b
 */
function covers(a, b) {
  if (a === b) return true;
  const A = a.split('/');
  const B = b.split('/');
  // Wildcards at the first level do not match topics starting with '$'.
  if ((A[0] === '#' || A[0] === '+') && B[0].startsWith('$')) return false;
  for (let i = 0; ; i++) {
    const x = A[i];
    const y = B[i];
    if (x === '#') return true; // matches this level, everything below, and the parent
    if (x === undefined) return y === undefined;
    if (y === undefined) return false; // b ended; a needs more levels (only '#' handled above)
    if (y === '#') return false;
    if (x === '+') continue;
    if (y === '+' || x !== y) return false;
  }
}

/**
 * Remove duplicate filters and filters covered by a broader one. Keeps the
 * order of first appearance.
 * @param {string[]} filters
 * @returns {string[]}
 */
function dedupeFilters(filters) {
  const unique = [];
  for (const f of filters || []) {
    if (typeof f !== 'string' || f === '') continue;
    validateTopic(f, { filter: true });
    if (!unique.includes(f)) unique.push(f);
  }
  return unique.filter((f) => !unique.some((g) => g !== f && covers(g, f)));
}

/**
 * Subscription filters for a set of patterns (Pattern objects or strings).
 * @param {(import('../types').Pattern|string)[]} patterns
 * @param {{literals?: any, context?: object}} [opts] used to compile string patterns
 * @returns {string[]}
 */
function filtersFor(patterns, opts = {}) {
  const list = Array.isArray(patterns) ? patterns : [patterns];
  return dedupeFilters(list.flatMap((p) => (typeof p === 'string' ? [compilePattern(p, opts).filter] : (p.filters || [p.filter]))));
}

module.exports = {
  compilePattern,
  combinePatterns,
  compilePatternAsync,
  renderTopic,
  filtersFor,
  dedupeFilters,
  covers,
  validateTopic,
};
