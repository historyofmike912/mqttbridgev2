// Structural and line diffs for fixtures, previews and the unsaved-changes guard. Pure.

/** Deep equality for JSON values; numbers compare with a tolerance (format §11: 1e-9). */
export function deepEqual(a, b, tol = 0) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Math.abs(a - b) <= tol;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i], tol));
  }
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k], tol));
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function joinPath(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

/**
 * Structural diff of `expected` vs `actual`.
 * @param {any} expected
 * @param {any} actual
 * @param {{subset?: boolean, tol?: number}} [opts] subset: ignore keys present only in actual (fixture subset match)
 * @returns {{path: string, kind: 'added'|'removed'|'changed', expected?: any, actual?: any}[]}
 */
export function diffJson(expected, actual, opts = {}, path = '$') {
  const tol = opts.tol ?? 1e-9;
  const out = [];
  if (isObj(expected) && isObj(actual)) {
    for (const k of Object.keys(expected)) {
      if (expected[k] === undefined) continue;
      if (!(k in actual) || actual[k] === undefined) out.push({ path: joinPath(path, k), kind: 'removed', expected: expected[k] });
      else out.push(...diffJson(expected[k], actual[k], opts, joinPath(path, k)));
    }
    if (!opts.subset) {
      for (const k of Object.keys(actual)) {
        if (actual[k] === undefined) continue;
        if (!(k in expected) || expected[k] === undefined) out.push({ path: joinPath(path, k), kind: 'added', actual: actual[k] });
      }
    }
    return out;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const n = Math.max(expected.length, actual.length);
    for (let i = 0; i < n; i++) {
      if (i >= actual.length) out.push({ path: joinPath(path, i), kind: 'removed', expected: expected[i] });
      else if (i >= expected.length) { if (!opts.subset) out.push({ path: joinPath(path, i), kind: 'added', actual: actual[i] }); }
      else out.push(...diffJson(expected[i], actual[i], opts, joinPath(path, i)));
    }
    return out;
  }
  if (!deepEqual(expected, actual, tol)) out.push({ path, kind: 'changed', expected, actual });
  return out;
}

/**
 * Line diff (LCS). Returns ops with ' ' (same), '-' (only in a), '+' (only in b).
 * @param {string} a
 * @param {string} b
 * @returns {{op: ' '|'-'|'+', line: string}[]}
 */
export function diffLines(a, b) {
  const A = String(a ?? '').split('\n');
  const B = String(b ?? '').split('\n');
  const n = A.length;
  const m = B.length;
  // guard against pathological sizes: fall back to a naive replace
  if (n * m > 4_000_000) {
    return [...A.map((line) => ({ op: '-', line })), ...B.map((line) => ({ op: '+', line }))];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ op: ' ', line: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ op: '-', line: A[i++] }); }
    else out.push({ op: '+', line: B[j++] });
  }
  while (i < n) out.push({ op: '-', line: A[i++] });
  while (j < m) out.push({ op: '+', line: B[j++] });
  return out;
}

/**
 * Normalise a fixture `diff` from the server (which may be a string, a list of
 * {path, expected, actual}, or {expected, actual}) into structured entries.
 */
export function normaliseFixtureDiff(diff) {
  if (diff == null || diff === '') return { kind: 'none' };
  if (typeof diff === 'string') return { kind: 'text', text: diff };
  if (Array.isArray(diff)) return { kind: 'entries', entries: diff };
  if (isObj(diff) && ('expected' in diff || 'actual' in diff)) {
    return { kind: 'entries', entries: diffJson(diff.expected, diff.actual, { subset: diff.subset !== false }) };
  }
  return { kind: 'json', value: diff };
}
