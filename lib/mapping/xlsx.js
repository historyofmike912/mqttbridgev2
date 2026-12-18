'use strict';
/**
 * Minimal .xlsx reader for the mapping import (the Electracom "MQTT Mapping" workbook), with no
 * dependency beyond Node's zlib: an .xlsx file is a zip of XML parts.
 *
 *   readXlsx(buffer) -> [{name, rows: string[][], uncached}]   one entry per worksheet, in order
 *
 * Cells come back as text: shared and inline strings (rich text runs joined), numbers as stored
 * (e.g. "3", "20.5"), booleans as "true"/"false", formulas as their cached value, errors (#N/A)
 * as "". A formula saved without a cached value (some tools other than Excel write those) reads
 * as "" and is counted in `uncached`. Number formats are not applied, so a date cell reads as its serial number. Missing
 * cells are "", and every row of a sheet has the same length.
 *
 * Not supported (clear errors): encrypted or password-protected workbooks, zip64 archives, the
 * old binary .xls format, and archives that inflate beyond the limits below.
 */
const zlib = require('zlib');

const LIMITS = {
  /** largest inflated size of one part */
  entryBytes: 32 * 1024 * 1024,
  /** largest inflated size of all parts read */
  totalBytes: 96 * 1024 * 1024,
  sheets: 64,
  rows: 200000,
  columns: 512,
};

function xlsxError(message) {
  return Object.assign(new Error(`xlsx: ${message}`), { code: 'E_MAPPING' });
}

// ------------------------------------------------------------------ zip

/**
 * The archive's file table: name -> {method, compSize, size, offset}.
 * @param {Buffer} buf
 */
function zipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw xlsxError('not an .xlsx file (too short)');
  if (buf.readUInt32LE(0) === 0xe011cfd0) throw xlsxError('this looks like an old .xls or an encrypted workbook; save it as .xlsx without a password');
  if (buf.readUInt32LE(0) !== 0x04034b50) throw xlsxError('not an .xlsx file (not a zip archive)');
  // end of central directory: 22 bytes plus a comment of up to 65535 bytes, at the very end
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw xlsxError('damaged archive (no central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw xlsxError('zip64 archives are not supported');
  /** @type {Map<string, {method: number, compSize: number, size: number, offset: number}>} */
  const out = new Map();
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw xlsxError('damaged archive (bad central directory entry)');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (flags & 1) throw xlsxError('the workbook is encrypted; save it without a password');
    out.set(name, { method, compSize, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/**
 * @param {Buffer} buf
 * @param {Map<string, any>} entries
 * @param {{total: number}} budget
 * @param {string} name
 * @returns {string|null} the part as UTF-8 text, or null when absent
 */
function readEntry(buf, entries, budget, name) {
  const e = entries.get(name);
  if (!e) return null;
  if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) throw xlsxError(`damaged archive (bad local header for ${name})`);
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  const data = buf.subarray(start, start + e.compSize);
  if (data.length !== e.compSize) throw xlsxError(`damaged archive (${name} is truncated)`);
  const room = Math.min(LIMITS.entryBytes, LIMITS.totalBytes - budget.total);
  let raw;
  if (e.method === 0) raw = data;
  else if (e.method === 8) {
    try {
      raw = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, room) });
    } catch (err) {
      if (/** @type {any} */ (err).code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large/i.test(String(err && err.message))) throw xlsxError('the workbook is too large');
      throw xlsxError(`damaged archive (${name}: ${err && /** @type {any} */ (err).message})`);
    }
  } else throw xlsxError(`unsupported compression method ${e.method} in ${name}`);
  if (raw.length > room) throw xlsxError('the workbook is too large');
  budget.total += raw.length;
  return raw.toString('utf8').replace(/^﻿/, '');
}

// ------------------------------------------------------------------ xml helpers

/** Drop namespace prefixes from element names (`<x:row>` -> `<row>`), as some writers use them. */
function unprefix(xml) {
  return xml.replace(/<(\/?)[A-Za-z_][\w.-]*:(?=[A-Za-z_])/g, '<$1');
}

/** @param {string} s */
function decode(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try { return String.fromCodePoint(code); } catch (_) { return m; }
  });
}

/** Attributes of a start tag body, prefixes kept (`r:id`). @param {string} s */
function attrs(s) {
  /** @type {Object<string, string>} */
  const out = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = decode(m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** The text of every `<t>` in a fragment, joined (rich text runs); phonetic runs are skipped. */
function textOf(fragment) {
  const f = fragment.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  const re = /<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g;
  let m;
  while ((m = re.exec(f))) out += m[1] === undefined ? '' : decode(m[1]);
  return out;
}

/** Relationships of a part: id -> {target (archive path), type}. */
function relationships(xml, baseDir) {
  /** @type {Map<string, {target: string, type: string}>} */
  const out = new Map();
  if (!xml) return out;
  const re = /<Relationship\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(unprefix(xml)))) {
    const a = attrs(m[1]);
    if (!a.Id || !a.Target || a.TargetMode === 'External') continue;
    out.set(a.Id, { target: resolvePath(baseDir, a.Target), type: a.Type || '' });
  }
  return out;
}

/** @param {string} baseDir e.g. "xl/" @param {string} target */
function resolvePath(baseDir, target) {
  const parts = (target.startsWith('/') ? target.slice(1) : baseDir + target).split('/');
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return out.join('/');
}

/** "BC12" -> 54 (zero-based column), or -1. @param {string} ref */
function columnOf(ref) {
  const m = /^([A-Za-z]{1,3})/.exec(ref || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// ------------------------------------------------------------------ workbook

/**
 * @param {Buffer} buf the .xlsx file
 * @returns {{name: string, rows: string[][], uncached: number}[]}
 */
function readXlsx(buf) {
  const entries = zipEntries(buf);
  const budget = { total: 0 };
  const read = (name) => readEntry(buf, entries, budget, name);

  // the workbook part: from the package relationships, else the usual place
  const rootRels = relationships(read('_rels/.rels'), '');
  let wbPath = 'xl/workbook.xml';
  for (const r of rootRels.values()) if (/\/officeDocument$/.test(r.type)) wbPath = r.target;
  const wbXml = read(wbPath);
  if (wbXml === null) throw xlsxError('no workbook in the archive (is this an .xlsx file?)');
  const wbDir = wbPath.includes('/') ? wbPath.slice(0, wbPath.lastIndexOf('/') + 1) : '';
  const wbRels = relationships(read(`${wbDir}_rels/${wbPath.slice(wbDir.length)}.rels`), wbDir);

  // shared strings
  /** @type {string[]} */
  const shared = [];
  let ssPath = `${wbDir}sharedStrings.xml`;
  for (const r of wbRels.values()) if (/\/sharedStrings$/.test(r.type)) ssPath = r.target;
  const ssXml = read(ssPath);
  if (ssXml) {
    const re = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
    let m;
    const x = unprefix(ssXml);
    while ((m = re.exec(x))) shared.push(m[1] === undefined ? '' : textOf(m[1]));
  }

  // sheets, in workbook order
  const sheets = [];
  const sheetRe = /<sheet\b([^>]*?)\/?>/g;
  let sm;
  const wb = unprefix(wbXml);
  while ((sm = sheetRe.exec(wb))) {
    const a = attrs(sm[1]);
    const rid = Object.keys(a).find((k) => /:id$/.test(k));
    const rel = rid ? wbRels.get(a[rid]) : undefined;
    if (!rel || !/\/worksheet$/.test(rel.type)) continue; // chart sheets, dialog sheets
    if (sheets.length >= LIMITS.sheets) throw xlsxError(`more than ${LIMITS.sheets} sheets`);
    const xml = read(rel.target);
    if (xml === null) throw xlsxError(`sheet "${a.name}" is missing from the archive`);
    const parsed = parseSheet(unprefix(xml), shared, a.name);
    sheets.push({ name: a.name || `Sheet${sheets.length + 1}`, rows: parsed.rows, uncached: parsed.uncached });
  }
  return sheets;
}

/**
 * @param {string} xml worksheet XML without element prefixes
 * @param {string[]} shared
 * @param {string} name for errors
 * @returns {{rows: string[][], uncached: number}}
 */
function parseSheet(xml, shared, name) {
  const dataStart = xml.indexOf('<sheetData');
  if (dataStart < 0) return { rows: [], uncached: 0 };
  const body = xml.slice(dataStart);
  /** @type {string[][]} */
  const rows = [];
  let width = 0;
  let next = 0;
  let uncached = 0;
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rm;
  while ((rm = rowRe.exec(body))) {
    const ra = attrs(rm[1]);
    const index = ra.r ? parseInt(ra.r, 10) - 1 : next;
    if (!(index >= 0)) continue;
    if (index >= LIMITS.rows) throw xlsxError(`sheet "${name}" has more than ${LIMITS.rows} rows`);
    next = index + 1;
    /** @type {string[]} */
    const cells = [];
    let col = 0;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    const inner = rm[2] || '';
    while ((cm = cellRe.exec(inner))) {
      const ca = attrs(cm[1]);
      const at = ca.r ? columnOf(ca.r) : col;
      col = (at >= 0 ? at : col) + 1;
      if (col > LIMITS.columns) throw xlsxError(`sheet "${name}" has more than ${LIMITS.columns} columns`);
      const content = cm[2] || '';
      const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(content);
      const v = vm ? decode(vm[1]) : '';
      if ((!vm || vm[1] === '') && ca.t !== 'inlineStr' && /<f\b/.test(content)) uncached++;
      let text;
      switch (ca.t) {
        case 's': text = shared[parseInt(v, 10)] ?? ''; break;
        case 'inlineStr': text = textOf(content.replace(/<f\b[\s\S]*?<\/f>/g, '')); break;
        case 'b': text = v === '1' ? 'true' : v === '0' ? 'false' : v; break;
        case 'e': text = ''; break;
        default: text = v; // n, str (formula string), d (ISO date)
      }
      while (cells.length < col - 1) cells.push('');
      cells[col - 1] = text;
    }
    while (rows.length < index) rows.push([]);
    rows[index] = cells;
    width = Math.max(width, cells.length);
  }
  // trailing empty rows go; every row gets the same width
  while (rows.length && rows[rows.length - 1].every((c) => c === '')) rows.pop();
  return { rows: rows.map((r) => { const out = r.slice(); while (out.length < width) out.push(''); return out; }), uncached };
}

module.exports = { readXlsx, LIMITS, columnOf };
