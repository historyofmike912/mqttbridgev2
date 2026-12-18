// Integration mapping (message templates / assets / point templates) <-> CSV. Pure: no DOM access.
//
// Columns follow docs/internals.md `mapping`:
//   templates:       messageType, topic, payload, qos, retain, <any extra column>
//   assets:          device, match.<attr>…, site, floor, guid, room, payloadTypes, <any extra column>
//   pointTemplates:  subtype, match.<attr>…, name, writable, <any extra column>
// Nested objects are flattened to `<object>.<key>` columns (`match.equipRef`,
// `writePolicy.priority`) and lists are joined with `;`, as the server writes them. Headers are
// matched case- and punctuation-insensitively against the same aliases as the server import
// (lib/mapping/csv.js), e.g. "Payload Types", "IFC GUID", "External Name", and cells follow the
// same conversion rules (coerceCell there). test/unit/mapping-parity.test.js runs both
// implementations on the same files, so they cannot drift apart unnoticed.

import { parseCsvObjects, serializeCsv } from './csv.mjs';

export const MAPPING_KINDS = {
  templates: { key: 'messageType', leading: ['messageType'], trailing: ['topic', 'payload', 'qos', 'retain'] },
  assets: { key: 'device', leading: ['device'], trailing: ['site', 'floor', 'guid', 'room'] },
  pointTemplates: { key: 'name', leading: ['subtype'], trailing: ['name', 'writable'] },
};

// canonical column → header aliases (normalized: lowercase, alphanumerics only); equal to FIELDS
// in lib/mapping/csv.js (checked by the parity test)
export const ALIASES = {
  templates: {
    messageType: ['messagetype', 'type', 'message', 'msgtype', 'payloadtype'],
    route: ['route', 'routename'],
    topic: ['topic', 'topictemplate'],
    payload: ['payload', 'payloadtemplate', 'template'],
    codec: ['codec'], qos: ['qos'], retain: ['retain'], description: ['description', 'notes'],
  },
  assets: {
    device: ['device', 'deviceid', 'devicename', 'asset', 'assetid'],
    name: ['name', 'assetname', 'displayname', 'assettag'],
    subtype: ['subtype', 'assetsubtype', 'assettype', 'equiptype', 'devicetype'],
    site: ['site', 'sitecode', 'building'], system: ['system'], floor: ['floor', 'level'],
    room: ['room', 'space', 'location'], guid: ['guid', 'ifcguid', 'ifc', 'globalid'],
    make: ['make', 'manufacturer', 'vendor'], model: ['model'],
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
    priority: ['priority', 'writepriority'], ttl: ['ttl', 'timetolive', 'writettl', 'lifetime'],
    telemetryType: ['telemetrytype', 'telemetry'], polarity: ['polarity'],
    deadband: ['deadband', 'covincrement'], description: ['description', 'notes'],
  },
};

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/** Canonical column name for a CSV header of a mapping kind (unknown headers pass through). */
export function canonicalColumn(kind, header) {
  const h = String(header).trim();
  const m = /^match\s*[.:\s]\s*(.+)$/i.exec(h);
  if (m) return 'match.' + m[1].trim();
  if (h.includes('.')) return h;
  const n = norm(h);
  for (const [canon, aliases] of Object.entries(ALIASES[kind] || {})) {
    if (norm(canon) === n || aliases.includes(n)) return canon;
  }
  return h;
}

/** Which mapping table a CSV file belongs to, from its name (null when unclear). */
export function guessMappingKind(filename) {
  const n = String(filename || '').toLowerCase();
  if (/point/.test(n)) return 'pointTemplates';
  if (/templ|message|payload|topic/.test(n)) return 'templates';
  if (/asset|device|equip/.test(n)) return 'assets';
  return null;
}

// cell conversion rules, as CELL_RULES in lib/mapping/csv.js
export const CELL_RULES = {
  BOOLEAN: new Set(['writable', 'retain', 'enabled', 'readOnly']),
  NUMERIC: new Set(['priority', 'deadband', 'qos']),
  LISTS: new Set(['payloadTypes']),
  /** template text: never parsed as JSON */
  TEXT: new Set(['topic', 'payload', 'description']),
};
const TRUE_WORDS = ['true', 'yes', 'y', '1', 'x', 'rw', 'w'];
const FALSE_WORDS = ['false', 'no', 'n', '0', 'r', 'ro', ''];

function parseJson(v) {
  if (!((v.startsWith('{') && v.endsWith('}')) || (v.startsWith('[') && v.endsWith(']')))) return undefined;
  try { return JSON.parse(v); } catch { return undefined; }
}

/** A cell's value by its key (the part after the last `.`); same rules as the server's coerceCell. */
function coerceCell(key, v) {
  const { BOOLEAN, NUMERIC, LISTS, TEXT } = CELL_RULES;
  if (BOOLEAN.has(key)) {
    const l = v.toLowerCase();
    if (TRUE_WORDS.includes(l)) return true;
    if (FALSE_WORDS.includes(l)) return false;
    return v;
  }
  if (NUMERIC.has(key)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : v;
  }
  if (LISTS.has(key)) {
    const arr = v.startsWith('[') ? parseJson(v) : undefined;
    if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean);
    return v.split(/[;|,]/).map((x) => x.trim()).filter(Boolean);
  }
  if (!TEXT.has(key)) {
    const j = parseJson(v);
    if (j !== undefined) return j;
  }
  return v;
}

/** Put a cell's value into a row: `match.x` / `writePolicy.x` columns go into nested objects. */
function setCell(row, column, value) {
  const dot = column.indexOf('.');
  if (dot > 0) {
    const head = column.slice(0, dot);
    row[head] = row[head] && typeof row[head] === 'object' ? row[head] : {};
    row[head][column.slice(dot + 1)] = value;
  } else row[column] = value;
}

/** Column list for a set of rows, in a stable, readable order. */
export function mappingColumns(kind, rows) {
  const spec = MAPPING_KINDS[kind] || { leading: [], trailing: [] };
  const matchKeys = new Set();
  const extra = new Set();
  for (const r of rows || []) {
    for (const [k, v] of Object.entries(r || {})) {
      if (k === 'match' && v && typeof v === 'object') Object.keys(v).forEach((m) => matchKeys.add(m));
      else if (!spec.leading.includes(k) && !spec.trailing.includes(k)) extra.add(k);
    }
  }
  return [
    ...spec.leading,
    ...[...matchKeys].map((m) => 'match.' + m),
    ...spec.trailing,
    ...[...extra],
  ];
}

function cellValue(v) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.join(';');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** A row as CSV cells: nested objects become `<object>.<key>` columns, as the server writes. */
function flattenRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (v === undefined || v === null) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) if (v2 !== undefined && v2 !== null) out[`${k}.${k2}`] = cellValue(v2);
    } else out[k] = cellValue(v);
  }
  return out;
}

/**
 * CSV text for a table, in the server's format (lib/mapping/csv.js toCsv), so a file exported
 * here imports the same way in either place.
 * @param {'templates'|'assets'|'pointTemplates'} kind
 * @param {object[]} rows
 * @returns {string}
 */
export function mappingToCsv(kind, rows) {
  const spec = MAPPING_KINDS[kind] || { leading: [], trailing: [] };
  const flat = (rows || []).map(flattenRow);
  const present = new Set(flat.flatMap((r) => Object.keys(r)));
  const cols = [];
  const add = (c) => { if (present.has(c) && !cols.includes(c)) cols.push(c); };
  spec.leading.forEach(add);
  [...present].filter((c) => c.startsWith('match.')).forEach(add);
  spec.trailing.forEach(add);
  for (const r of flat) Object.keys(r).forEach(add);
  if (!cols.length) cols.push(...spec.leading, ...spec.trailing);
  return serializeCsv([cols, ...flat.map((r) => cols.map((c) => (r[c] === undefined ? '' : r[c])))]);
}

/**
 * Convert one cell to a JSON value (CSV import and the table editor). `match.*` cells stay text;
 * others follow the server's rules (booleans, numbers, lists, JSON objects, text).
 */
export function parseCell(column, raw) {
  const s = raw == null ? '' : String(raw).trim();
  if (s === '') return undefined;
  if (/^match\./.test(column)) return s;
  const base = column.includes('.') ? column.slice(column.lastIndexOf('.') + 1) : column;
  return coerceCell(base, s);
}

/**
 * @param {'templates'|'assets'|'pointTemplates'} kind
 * @param {string} text CSV with a header row
 * @returns {{rows: object[], errors: {row: number, message: string}[], columns: string[]}}
 */
export function csvToMapping(kind, text) {
  const parsed = parseCsvObjects(text);
  const errors = [];
  const spec = MAPPING_KINDS[kind];
  if (!spec) return { rows: [], errors: [{ row: 0, message: `unknown mapping kind ${kind}` }], columns: parsed.columns };
  if (parsed.columns.length === 0) return { rows: [], errors: [{ row: 0, message: 'CSV is empty' }], columns: parsed.columns };
  const headerOf = new Map();
  for (const h of parsed.columns) if (h) headerOf.set(canonicalColumn(kind, h), h);
  const columns = [...headerOf.keys()];
  const required = spec.key;
  if (!columns.includes(required) && !(kind === 'templates' && columns.includes('route'))) errors.push({ row: 1, message: `missing required column "${required}"` });
  const rows = [];
  parsed.records.forEach((rec, i) => {
    const row = {};
    for (const c of columns) {
      if (!c) continue;
      const v = parseCell(c, rec[headerOf.get(c)]);
      if (v === undefined) continue;
      setCell(row, c, v);
    }
    if (Object.keys(row).length === 0) return;
    if (columns.includes(required) && (row[required] === undefined || row[required] === '') && !(kind === 'templates' && row.route)) {
      errors.push({ row: i + 2, message: `row has no ${required}` });
    }
    rows.push(row);
  });
  if (kind === 'assets') {
    const seen = new Map();
    rows.forEach((r, i) => {
      if (r.device === undefined) return;
      if (seen.has(r.device)) errors.push({ row: i + 2, message: `duplicate device "${r.device}" (also row ${seen.get(r.device)})` });
      else seen.set(r.device, i + 2);
    });
  }
  return { rows, errors, columns };
}
