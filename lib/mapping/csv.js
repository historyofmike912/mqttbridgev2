'use strict';
/**
 * CSV import/export of an integration's `mapping` (Electracom three-tab model):
 *
 *   templates.csv        message type → topic / payload template choice
 *   assets.csv           device + match columns + site/system/floor/room/guid/make/model/serial,
 *                        subtype, payload types
 *   point_templates.csv  subtype + match columns + external name, units override, writable,
 *                        priority, ttl, telemetryType, polarity, …
 *
 * Match predicates are flattened to `match.<attr>` columns (e.g. `match.equipRef`, `match.class`).
 * Nested objects such as `writePolicy` flatten to `writePolicy.<key>`. Header names are
 * matched case- and punctuation-insensitively against known aliases ("External Name",
 * "IFC GUID", "Units Override", …). Unknown columns pass through unchanged into the row, so
 * templates can use them as `p.asset.<col>` / `p.map.<col>`. Empty cells are omitted.
 *
 * Cells are converted by one set of rules (`coerceCell`), which the browser's import and cell
 * editor (static/js/lib/mapping-csv.mjs) follow too; test/unit/mapping-parity.test.js keeps the
 * two in step. The MQTT Mapping workbook itself (.xlsx) is read by `importXlsx` (./xlsx.js).
 */
const Papa = require('papaparse');

/** canonical key → aliases (normalized: lowercase, alphanumerics only) */
const FIELDS = {
  templates: {
    messageType: ['messagetype', 'type', 'message', 'msgtype', 'payloadtype'],
    route: ['route', 'routename'],
    topic: ['topic', 'topictemplate'],
    payload: ['payload', 'payloadtemplate', 'template'],
    codec: ['codec'],
    qos: ['qos'],
    retain: ['retain'],
    description: ['description', 'notes'],
  },
  assets: {
    device: ['device', 'deviceid', 'devicename', 'asset', 'assetid'],
    name: ['name', 'assetname', 'displayname', 'assettag'],
    subtype: ['subtype', 'assetsubtype', 'assettype', 'equiptype', 'devicetype'],
    site: ['site', 'sitecode', 'building'],
    system: ['system'],
    floor: ['floor', 'level'],
    room: ['room', 'space', 'location'],
    guid: ['guid', 'ifcguid', 'ifc', 'globalid'],
    make: ['make', 'manufacturer', 'vendor'],
    model: ['model'],
    // UDMI naming (system.serial_no / software.firmware), so templates read the same keys
    serial_no: ['serialno', 'serial', 'serialnumber'],
    firmware: ['firmware', 'firmwareversion', 'fw', 'softwareversion', 'software'],
    location_site: ['locationsite'],
    payloadTypes: ['payloadtypes', 'payloads', 'messagetypes'],
    description: ['description', 'notes'],
  },
  pointTemplates: {
    subtype: ['subtype', 'assetsubtype', 'assettype', 'equiptype', 'devicetype'],
    name: ['name', 'externalname', 'pointname', 'dboname', 'datapoint', 'tagname', 'tag'],
    units: ['units', 'unitsoverride', 'unit', 'engunits'],
    writable: ['writable', 'writeable', 'rw', 'commandable'],
    priority: ['priority', 'writepriority'],
    ttl: ['ttl', 'timetolive', 'writettl', 'lifetime'],
    telemetryType: ['telemetrytype', 'telemetry'],
    polarity: ['polarity'],
    deadband: ['deadband', 'covincrement'],
    description: ['description', 'notes'],
  },
};

const NUMERIC = new Set(['priority', 'deadband', 'qos']);
const BOOLEAN = new Set(['writable', 'retain', 'enabled', 'readOnly']);
const LISTS = new Set(['payloadTypes']);
/** template text: never parsed as JSON (a payload template is JSON or YAML text) */
const TEXT = new Set(['topic', 'payload', 'description']);

/** sheet names as exported */
const SHEETS = { templates: 'templates', assets: 'assets', pointTemplates: 'point_templates' };

/** @param {string} h */
function norm(h) {
  return String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * @param {'templates'|'assets'|'pointTemplates'} kind
 * @param {string} header
 * @returns {{key: string, nested?: string}}  key = canonical or original; nested = `match` etc.
 */
function canonicalHeader(kind, header) {
  const h = String(header).trim();
  const dot = h.indexOf('.');
  if (dot > 0) {
    const head = h.slice(0, dot);
    const rest = h.slice(dot + 1).trim();
    if (norm(head) === 'match') return { key: rest, nested: 'match' };
    return { key: rest, nested: head.trim() };
  }
  const m = /^match\s*[:\s]\s*(.+)$/i.exec(h);
  if (m) return { key: m[1].trim(), nested: 'match' };
  const n = norm(h);
  for (const [canon, aliases] of Object.entries(FIELDS[kind] || {})) {
    if (norm(canon) === n || aliases.includes(n)) return { key: canon };
  }
  return { key: h };
}

/** @param {string} v */
function parseBool(v) {
  const s = String(v).trim().toLowerCase();
  if (['true', 'yes', 'y', '1', 'x', 'rw', 'w'].includes(s)) return true;
  if (['false', 'no', 'n', '0', 'r', 'ro', ''].includes(s)) return false;
  return v;
}

/** @param {string} v */
function parseJson(v) {
  if (!((v.startsWith('{') && v.endsWith('}')) || (v.startsWith('[') && v.endsWith(']')))) return undefined;
  try { return JSON.parse(v); } catch (_) { return undefined; }
}

/**
 * One cell's value, by its column key (the last part of `writePolicy.priority`):
 * booleans ("yes", "x", "rw" …), numbers (priority, deadband, qos), lists (payloadTypes, split on
 * `;`, `,` or `|`, or a JSON array), JSON objects/arrays in other columns, else trimmed text.
 * `match.*` cells are never converted (see parseCsv).
 * @param {string} key @param {string} raw
 */
function coerceCell(key, raw) {
  const v = String(raw).trim();
  if (BOOLEAN.has(key)) return parseBool(v);
  if (NUMERIC.has(key)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : v;
  }
  if (LISTS.has(key)) {
    const arr = v.startsWith('[') ? parseJson(v) : undefined;
    if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean);
    return v.split(/[;|,]/).map((s) => s.trim()).filter(Boolean);
  }
  if (!TEXT.has(key)) {
    const j = parseJson(v);
    if (j !== undefined) return j;
  }
  return v;
}
const coerce = coerceCell;

/**
 * Which mapping table a file or sheet is for, from its name (null when unclear). The browser's
 * guessMappingKind follows the same rules.
 * @param {string} name
 * @returns {'templates'|'assets'|'pointTemplates'|null}
 */
function guessMappingKind(name) {
  const n = String(name || '').toLowerCase();
  if (/point/.test(n)) return 'pointTemplates';
  if (/templ|message|payload|topic/.test(n)) return 'templates';
  if (/asset|device|equip/.test(n)) return 'assets';
  return null;
}

/**
 * Parse one tab.
 * @param {string} text
 * @param {'templates'|'assets'|'pointTemplates'} kind
 * @param {{rowOffset?: number}} [opts] rowOffset: rows above the header (sheets), for row numbers
 * @returns {{rows: any[], warnings: string[]}}
 */
function parseCsv(text, kind, opts = {}) {
  const warnings = [];
  const off = opts.rowOffset || 0;
  const res = Papa.parse(String(text || '').replace(/^﻿/, ''), { header: true, skipEmptyLines: 'greedy', transformHeader: (h) => h.trim() });
  for (const e of res.errors || []) if (e.code !== 'UndetectableDelimiter') warnings.push(`${SHEETS[kind]}: row ${e.row !== undefined ? e.row + 2 + off : '?'}: ${e.message}`);
  const headers = (res.meta && res.meta.fields) || [];
  const mapped = headers.map((h) => ({ header: h, ...canonicalHeader(kind, h) }));
  const rows = [];
  for (const rec of res.data) {
    const row = {};
    for (const m of mapped) {
      const raw = rec[m.header];
      if (raw === undefined || raw === null || String(raw).trim() === '') continue;
      if (m.nested) {
        row[m.nested] = row[m.nested] || {};
        row[m.nested][m.key] = m.nested === 'match' ? String(raw).trim() : coerce(m.key, raw);
      } else row[m.key] = coerce(m.key, raw);
    }
    if (Object.keys(row).length) rows.push(row);
  }
  if (kind === 'assets') rows.forEach((r, i) => { if (r.device === undefined && !r.match) warnings.push(`assets: row ${i + 2 + off}: no device and no match columns`); });
  if (kind === 'pointTemplates') rows.forEach((r, i) => { if (!r.match && r.subtype === undefined) warnings.push(`point_templates: row ${i + 2 + off}: no subtype and no match columns`); });
  warnings.push(...checkRows(kind, rows, off, mapped.filter((m) => !m.nested && !(FIELDS[kind] && FIELDS[kind][m.key])).map((m) => m.header)));
  if (kind === 'pointTemplates') {
    const { fromVocab } = require('../template/units');
    rows.forEach((r, i) => {
      if (r.units !== undefined && r.units !== '' && fromVocab(r.units) === undefined) warnings.push(`point_templates: row ${i + 2 + off}: units "${r.units}" not recognized (use an NF units name such as DEGREES_CELSIUS, or a symbol such as °C); payloads will carry no units for it`);
    });
  }
  return { rows, warnings };
}

/** Characters that cannot appear in one MQTT topic level, by what they do. */
const TOPIC_BREAKERS = [[/\//, '"/" (it adds topic levels)'], [/[+#]/, '"+" or "#" (MQTT wildcards)'], [/\s/, 'whitespace'], [/[\u0000-\u001f]/, 'a control character']];

/** Asset columns that the Electracom protocol uses as topic levels (site/system/floor/device). */
const TOPIC_COLUMNS = ['device', 'site', 'system', 'floor'];

/**
 * Why `v` cannot be one MQTT topic level, or null when it can.
 * @param {any} v
 */
function topicLevelProblem(v) {
  if (v === undefined || v === null || typeof v === 'object') return null;
  const s = String(v);
  const bad = TOPIC_BREAKERS.filter(([re]) => re.test(s)).map(([, what]) => what);
  return bad.length ? bad.join(', ') : null;
}

/** "rows 2, 3, 5 and 4 more" @param {number[]} ns */
function rowList(ns) {
  const shown = ns.slice(0, 5).join(', ');
  return `${ns.length === 1 ? 'row' : 'rows'} ${shown}${ns.length > 5 ? ` and ${ns.length - 5} more` : ''}`;
}

/**
 * Problems in one table that would import without an error but not work: columns the bridge does
 * not know, values that break topics, point templates without a name or that shadow each other.
 * @param {'templates'|'assets'|'pointTemplates'} kind @param {any[]} rows @param {number} off
 * @param {string[]} unknown headers that are not a known column of this table
 * @returns {string[]}
 */
function checkRows(kind, rows, off, unknown) {
  const out = [];
  const sheet = SHEETS[kind];
  const at = (i) => i + 2 + off;
  if (unknown.length) {
    out.push(`${sheet}: ${unknown.length === 1 ? 'column' : 'columns'} ${unknown.map((h) => `"${h}"`).join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not known to the bridge; kept on each row as extra fields, used only if a template reads them. If one means a known column, rename it to one of: ${[...Object.keys(FIELDS[kind] || {}), ...(kind === 'templates' ? [] : ['match.<attribute>'])].join(', ')}`);
  }
  if (kind === 'assets') {
    rows.forEach((r, i) => {
      for (const col of TOPIC_COLUMNS) {
        const why = topicLevelProblem(r[col]);
        if (why) out.push(`assets: row ${at(i)}: ${col} "${r[col]}" contains ${why}, so it cannot be one MQTT topic level${col === 'device' ? '; use a short id such as ahu-1003001 as the device and put a GUID in the guid column' : ''}`);
      }
    });
  }
  if (kind === 'pointTemplates') {
    const unnamed = [];
    rows.forEach((r, i) => { if (r.name === undefined || r.name === '') unnamed.push(at(i)); });
    if (unnamed.length) out.push(`point_templates: ${rowList(unnamed)}: no external name (name / External Name column), so those points keep the name the protocol renders`);
    // a row with a subtype and no match columns matches every point of that subtype: rows after it
    // with the same subtype never match (first match wins)
    const catchAll = new Map();
    const shadowed = new Map();
    rows.forEach((r, i) => {
      if (r.subtype === undefined || r.subtype === '' || r.subtype === '*') return;
      const st = String(r.subtype);
      if (catchAll.has(st)) { shadowed.set(st, [...(shadowed.get(st) || []), at(i)]); return; }
      if (!r.match || !Object.keys(r.match).length) catchAll.set(st, at(i));
    });
    for (const [st, ns] of shadowed) out.push(`point_templates: row ${catchAll.get(st)} (subtype "${st}") has no match columns, so it matches every point of that subtype and ${rowList(ns)} never ${ns.length === 1 ? 'matches' : 'match'}; add match.<attribute> columns (for example match.class)`);
  }
  return out;
}

/**
 * Problems across the tables: point-template subtypes no asset has, and assets whose points can
 * get no point template.
 * @param {{assets?: any[], pointTemplates?: any[]}} mapping
 * @returns {{assets: string[], pointTemplates: string[]}}
 */
function crossCheck(mapping) {
  const out = { assets: [], pointTemplates: [] };
  const assets = (mapping && mapping.assets) || [];
  const tpls = (mapping && mapping.pointTemplates) || [];
  if (!assets.length || !tpls.length) return out;
  const subtypeOf = (a) => a.subtype ?? a.type ?? a.assetType;
  const assetSubtypes = new Set(assets.map(subtypeOf).filter((s) => s !== undefined && s !== null && s !== '').map(String));
  const tplSubtypes = [...new Set(tpls.map((t) => t.subtype).filter((s) => s !== undefined && s !== null && s !== '' && s !== '*').map(String))];
  const unused = tplSubtypes.filter((s) => !assetSubtypes.has(s));
  if (unused.length) out.pointTemplates.push(`point_templates: ${unused.length === 1 ? 'subtype' : 'subtypes'} ${unused.map((s) => `"${s}"`).join(', ')} ${unused.length === 1 ? 'is' : 'are'} not the subtype of any asset, so ${unused.length === 1 ? 'its rows match' : 'their rows match'} nothing${assetSubtypes.size ? '' : ' (no asset has a subtype: is the assets subtype column named differently?)'}`);
  const everyTplHasSubtype = tpls.every((t) => t.subtype !== undefined && t.subtype !== null && t.subtype !== '' && t.subtype !== '*');
  if (everyTplHasSubtype) {
    const none = [];
    assets.forEach((a, i) => { const s = subtypeOf(a); if (s === undefined || s === null || s === '') none.push(i); });
    if (none.length) out.assets.push(`assets: ${none.length} of ${assets.length} asset(s) have no subtype (${none.slice(0, 5).map((i) => `"${assets[i].device ?? assets[i].name ?? i + 1}"`).join(', ')}${none.length > 5 ? ', …' : ''}), and every point template names one, so their points get no point template`);
  }
  return out;
}

/**
 * Flatten rows to CSV text with a stable column order: known fields, then `match.*`,
 * then other nested objects, then pass-through columns in order of first appearance.
 * @param {any[]} rows
 * @param {'templates'|'assets'|'pointTemplates'} kind
 * @returns {string}
 */
function toCsv(rows, kind) {
  const known = Object.keys(FIELDS[kind] || {});
  const flat = (rows || []).map((r) => flattenRow(r));
  const seen = new Set();
  const order = [];
  const add = (k) => { if (!seen.has(k)) { seen.add(k); order.push(k); } };
  const present = new Set(flat.flatMap((r) => Object.keys(r)));
  for (const k of known) if (present.has(k)) add(k);
  for (const r of flat) for (const k of Object.keys(r)) if (k.startsWith('match.')) add(k);
  for (const r of flat) for (const k of Object.keys(r)) if (k.includes('.')) add(k);
  for (const r of flat) for (const k of Object.keys(r)) add(k);
  if (!order.length) order.push(...known.slice(0, 3));
  return Papa.unparse({ fields: order, data: flat.map((r) => order.map((k) => (r[k] === undefined ? '' : r[k]))) }, { newline: '\n' }) + '\n';
}

/** @param {any} row */
function flattenRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) out[k] = v.join(';');
    else if (typeof v === 'object') {
      for (const [k2, v2] of Object.entries(v)) {
        if (v2 === undefined || v2 === null) continue;
        out[`${k}.${k2}`] = Array.isArray(v2) ? v2.join(';') : typeof v2 === 'object' ? JSON.stringify(v2) : v2;
      }
    } else out[k] = v;
  }
  return out;
}

/**
 * Import the three tabs (any may be omitted) into a mapping object.
 * @param {{templates?: string, assets?: string, pointTemplates?: string, point_templates?: string}} texts
 * @returns {{mapping: {templates: any[], assets: any[], pointTemplates: any[]}, warnings: string[]}}
 */
function importMapping(texts) {
  const warnings = [];
  const mapping = { templates: [], assets: [], pointTemplates: [] };
  const tabs = [['templates', texts.templates], ['assets', texts.assets], ['pointTemplates', texts.pointTemplates ?? texts.point_templates]];
  for (const [kind, text] of tabs) {
    if (text === undefined || text === null) continue;
    const r = parseCsv(text, /** @type {any} */ (kind));
    mapping[kind] = r.rows;
    warnings.push(...r.warnings);
  }
  const x = crossCheck(mapping);
  warnings.push(...x.assets, ...x.pointTemplates);
  return { mapping, warnings };
}

/**
 * Export a mapping as three CSV files.
 * @param {{templates?: any[], assets?: any[], pointTemplates?: any[]}} mapping
 * @returns {{'templates.csv': string, 'assets.csv': string, 'point_templates.csv': string}}
 */
function exportMapping(mapping) {
  const m = mapping || {};
  return {
    'templates.csv': toCsv(m.templates || [], 'templates'),
    'assets.csv': toCsv(m.assets || [], 'assets'),
    'point_templates.csv': toCsv(m.pointTemplates || [], 'pointTemplates'),
  };
}

const WORKBOOK_FORMAT = 'nf-mqtt-bridge/mapping-workbook';

/**
 * Combined-workbook JSON: one object with the three sheets as arrays of flat rows (the same
 * columns as the CSVs), suitable for spreadsheet tools and the UI.
 * @param {{templates?: any[], assets?: any[], pointTemplates?: any[]}} mapping
 */
function toWorkbook(mapping) {
  const m = mapping || {};
  return {
    format: WORKBOOK_FORMAT,
    version: 1,
    sheets: {
      templates: (m.templates || []).map(flattenRow),
      assets: (m.assets || []).map(flattenRow),
      point_templates: (m.pointTemplates || []).map(flattenRow),
    },
  };
}

/**
 * Parse the combined-workbook JSON back into a mapping (cells go through the same header
 * aliasing and coercion as CSV).
 * @param {any} wb object or JSON string
 * @returns {{mapping: {templates: any[], assets: any[], pointTemplates: any[]}, warnings: string[]}}
 */
function fromWorkbook(wb) {
  const obj = typeof wb === 'string' ? JSON.parse(wb) : wb;
  if (!obj || typeof obj !== 'object' || !obj.sheets) throw Object.assign(new Error('not a mapping workbook (missing sheets)'), { code: 'E_MAPPING' });
  const sheets = obj.sheets;
  const texts = {};
  for (const [kind, name] of Object.entries(SHEETS)) {
    const rows = sheets[name] || sheets[kind];
    if (!Array.isArray(rows)) continue;
    const headers = [...new Set(rows.flatMap((r) => Object.keys(r || {})))];
    texts[kind] = Papa.unparse({ fields: headers, data: rows.map((r) => headers.map((h) => cell(r[h]))) });
  }
  return importMapping(texts);
}

/** Key columns a sheet's header must have to count as that table. */
const KEY_COLUMNS = { templates: ['messageType', 'route'], assets: ['device', 'match'], pointTemplates: ['name'] };

/**
 * How well a row works as the header of a table: the number of recognised columns, or 0 when the
 * table's key column is missing.
 * @param {'templates'|'assets'|'pointTemplates'} kind @param {string[]} cells
 */
function headerScore(kind, cells) {
  const keys = cells.filter((c) => String(c).trim() !== '').map((c) => canonicalHeader(kind, c))
    .map((h) => (h.nested === 'match' ? 'match' : !h.nested && FIELDS[kind][h.key] ? h.key : null)).filter(Boolean);
  if (!KEY_COLUMNS[kind].some((k) => keys.includes(k))) return 0;
  return new Set(keys).size;
}

/** How many rows at the top of a sheet may sit above its header (a title, a blank line). */
const HEADER_SEARCH_ROWS = 10;

/**
 * Which table a sheet holds and which row is its header. The sheet name decides when it is clear
 * ("Asset Schedule", "Point Templates", "Payload & Topic Templates"); otherwise the headers do.
 * @param {string} name @param {string[][]} rows
 * @returns {{kind: 'templates'|'assets'|'pointTemplates', headerRow: number}|null}
 */
function classifySheet(name, rows) {
  const top = rows.slice(0, HEADER_SEARCH_ROWS);
  const best = (kind) => {
    let at = -1;
    let score = 0;
    top.forEach((r, i) => { const sc = headerScore(kind, r); if (sc > score) { score = sc; at = i; } });
    return { kind, headerRow: at, score };
  };
  const byName = guessMappingKind(name);
  if (byName) {
    const b = best(byName);
    if (b.score >= 2) return { kind: byName, headerRow: b.headerRow };
    const first = rows.findIndex((r) => r.some((c) => String(c).trim() !== ''));
    return first < 0 ? null : { kind: byName, headerRow: first };
  }
  const scored = /** @type {const} */ (['pointTemplates', 'assets', 'templates']).map(best).filter((b) => b.score >= 2)
    .sort((a, b) => b.score - a.score);
  if (!scored.length || (scored.length > 1 && scored[0].score === scored[1].score)) return null;
  return { kind: scored[0].kind, headerRow: scored[0].headerRow };
}

/**
 * Import the MQTT Mapping workbook (.xlsx). Each sheet goes to the table its name or headers
 * name; sheets that are neither (notes, a cover page) are skipped with a warning. Rows above the
 * header row are ignored. Cells then go through the same aliasing and conversion as CSV.
 * @param {Buffer} buf
 * @returns {{mapping: {templates: any[], assets: any[], pointTemplates: any[]}, warnings: string[],
 *   sheets: {sheet: string, kind: string|null, headerRow?: number, rows: any[], warnings: string[]}[]}}
 */
function importXlsx(buf) {
  const { readXlsx } = require('./xlsx');
  const mapping = { templates: [], assets: [], pointTemplates: [] };
  const warnings = [];
  const sheets = [];
  for (const sh of readXlsx(buf)) {
    const pick = classifySheet(sh.name, sh.rows);
    if (!pick) {
      const w = `sheet "${sh.name}": skipped (not recognised as message templates, assets or point templates; name the sheet after its table or give it the usual headers)`;
      warnings.push(w);
      sheets.push({ sheet: sh.name, kind: null, rows: [], warnings: [w] });
      continue;
    }
    const text = Papa.unparse(sh.rows.slice(pick.headerRow), { newline: '\n' });
    const r = parseCsv(text, pick.kind, { rowOffset: pick.headerRow });
    const own = r.warnings.map((w) => `sheet "${sh.name}": ${w}`);
    if (sh.uncached) own.push(`sheet "${sh.name}": ${sh.uncached} formula cell(s) have no saved value and were read as empty; open the workbook in Excel and save it again`);
    mapping[pick.kind].push(...r.rows);
    warnings.push(...own);
    sheets.push({ sheet: sh.name, kind: pick.kind, headerRow: pick.headerRow + 1, rows: r.rows, warnings: own });
  }
  // warnings across tables go on the sheet they are about too, so the UI's per-sheet list shows them
  const x = crossCheck(mapping);
  for (const kind of /** @type {const} */ (['assets', 'pointTemplates'])) {
    if (!x[kind].length) continue;
    warnings.push(...x[kind]);
    const sh = sheets.find((s) => s.kind === kind);
    if (sh) sh.warnings.push(...x[kind].map((w) => `sheet "${sh.sheet}": ${w}`));
  }
  return { mapping, warnings, sheets };
}

/** @param {any} v */
function cell(v) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.join(';');
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

module.exports = {
  parseCsv, toCsv, importMapping, exportMapping, toWorkbook, fromWorkbook, importXlsx, classifySheet,
  canonicalHeader, coerceCell, guessMappingKind, crossCheck, topicLevelProblem, FIELDS, SHEETS, WORKBOOK_FORMAT,
  CELL_RULES: { BOOLEAN, NUMERIC, LISTS, TEXT },
};
