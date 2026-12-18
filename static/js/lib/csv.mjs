// RFC 4180 CSV parse/serialize. Pure: no DOM access.

/**
 * Guess the delimiter from the first line (outside quotes).
 * @param {string} text
 * @returns {string}
 */
export function detectDelimiter(text) {
  const candidates = [',', ';', '\t'];
  let line = '';
  let inQ = false;
  for (const ch of text) {
    if (ch === '"') inQ = !inQ;
    else if (!inQ && (ch === '\n' || ch === '\r')) break;
    line += inQ ? '' : ch;
  }
  let best = ',';
  let bestCount = 0;
  for (const d of candidates) {
    const n = line.split(d).length - 1;
    if (n > bestCount) { best = d; bestCount = n; }
  }
  return best;
}

/**
 * Parse CSV text into an array of rows (arrays of strings).
 * Handles quoted fields, escaped quotes (""), CRLF/LF/CR line endings and a UTF-8 BOM.
 * Blank lines are skipped.
 * @param {string} text
 * @param {{delimiter?: string}} [opts]
 * @returns {string[][]}
 */
export function parseCsv(text, opts = {}) {
  if (text == null) return [];
  let s = String(text);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const d = opts.delimiter || detectDelimiter(s);
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  let fieldStarted = false;
  const pushField = () => { row.push(field); field = ''; fieldStarted = false; };
  const pushRow = () => {
    pushField();
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && !fieldStarted) { inQ = true; fieldStarted = true; continue; }
    if (ch === d) { pushField(); continue; }
    if (ch === '\r') { if (s[i + 1] === '\n') i++; pushRow(); continue; }
    if (ch === '\n') { pushRow(); continue; }
    field += ch;
    fieldStarted = true;
  }
  if (field !== '' || row.length > 0) pushRow();
  return rows;
}

/**
 * Parse CSV with a header row into objects keyed by trimmed header names.
 * @param {string} text
 * @returns {{columns: string[], records: Record<string,string>[]}}
 */
export function parseCsvObjects(text, opts = {}) {
  const rows = parseCsv(text, opts);
  if (rows.length === 0) return { columns: [], records: [] };
  const columns = rows[0].map((c) => c.trim());
  const records = rows.slice(1).map((r) => {
    const o = {};
    columns.forEach((c, i) => { if (c) o[c] = r[i] ?? ''; });
    return o;
  });
  return { columns, records };
}

/** Quote a CSV field when it needs it. */
export function csvField(v, delimiter = ',') {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (s.includes('"') || s.includes(delimiter) || s.includes('\n') || s.includes('\r') || /^\s|\s$/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/**
 * Serialize rows (arrays) to CSV with CRLF line endings (RFC 4180).
 * @param {any[][]} rows
 */
export function serializeCsv(rows, opts = {}) {
  const d = opts.delimiter || ',';
  return rows.map((r) => r.map((v) => csvField(v, d)).join(d)).join('\r\n') + (rows.length ? '\r\n' : '');
}
