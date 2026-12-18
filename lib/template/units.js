'use strict';

/**
 * NF units <-> UDMI / DBO / symbol / BACnet (§5.4 $units, $unitsFrom).
 *
 * The data lives in units-table.js, generated from NF's Units enum by
 * tools/gen-units.js. NF's enum is the BACnet engineering-units enum, so the
 * UDMI names follow gobac src/udmi/units.go (UnitsToUDMI / UnitsFromUDMI).
 */

const TABLE = require('./units-table');

/** @typedef {'nf'|'udmi'|'dbo'|'symbol'|'bacnet'|'proto'} Vocabulary */

/**
 * @typedef {object} UnitRow
 * @property {string} nf NF enum name, e.g. DEGREES_CELSIUS
 * @property {number} proto NF proto enum number
 * @property {number} bacnet BACnet engineering-units number
 * @property {string} udmi UDMI unit name, e.g. Degrees-Celsius
 * @property {string|null} dbo Digital Buildings Ontology unit, e.g. degrees_celsius
 * @property {string|null} symbol display symbol, e.g. °C
 * @property {string[]} aliases other accepted symbols
 */

/** @type {UnitRow[]} */
const UNITS = TABLE.units.map(([nf, proto, bacnet, udmi, dbo, symbol, aliases]) =>
  Object.freeze({ nf, proto, bacnet, udmi, dbo, symbol, aliases: Object.freeze(aliases) }));

const byNf = new Map();
const byProto = new Map();
const byBacnet = new Map();
const byUdmiKey = new Map();
const byDbo = new Map();
const bySymbol = new Map();
const bySymbolLower = new Map();

function udmiKey(s) {
  return String(s).trim().toLowerCase().replace(/_/g, '-');
}

function put(map, key, row, preferred) {
  if (key == null || key === '') return;
  if (!map.has(key) || preferred === row.nf) map.set(key, row);
}

for (const row of UNITS) {
  byNf.set(row.nf, row);
  byProto.set(row.proto, row);
  byBacnet.set(row.bacnet, row);
  byUdmiKey.set(udmiKey(row.udmi), row);
  put(byDbo, row.dbo, row, TABLE.prefer.dbo[row.dbo]);
  put(bySymbol, row.symbol, row, TABLE.prefer.symbol[row.symbol]);
}
// Aliases never displace a canonical symbol.
for (const row of UNITS) {
  for (const a of row.aliases) put(bySymbol, a, row, undefined);
}
// Case-insensitive fallback only where it is unambiguous ("KWH" -> kWh, but
// "MS" could be ms or mS, so it is not resolved).
for (const [k, row] of bySymbol) {
  const lk = k.toLowerCase();
  if (!bySymbolLower.has(lk)) bySymbolLower.set(lk, row);
  else if (bySymbolLower.get(lk) !== row) bySymbolLower.set(lk, null);
}

const VOCABS = ['nf', 'udmi', 'dbo', 'symbol', 'bacnet', 'proto'];

/**
 * Resolve an NF unit given as an enum name (any case), a proto number, or a
 * name with a `UNITS_` prefix stripped. Returns null for unknown/unset units.
 * @param {string|number|null|undefined} nfUnits
 * @returns {UnitRow|null}
 */
function lookup(nfUnits) {
  if (nfUnits == null || nfUnits === '') return null;
  if (typeof nfUnits === 'number') return byProto.get(nfUnits) || null;
  const s = String(nfUnits).trim();
  if (/^\d+$/.test(s)) return byProto.get(Number(s)) || null;
  return byNf.get(s.toUpperCase().replace(/[-\s]/g, '_')) || null;
}

/**
 * NF units → vocabulary. Unknown units (and UNITS_UNKNOWN) give undefined so
 * the key is omitted, matching gobac's UnitsToUDMI returning "".
 * @param {string|number|null|undefined} nfUnits
 * @param {Vocabulary} [vocabulary='udmi']
 * @returns {string|number|undefined}
 */
function toVocab(nfUnits, vocabulary = 'udmi') {
  const v = String(vocabulary || 'udmi').toLowerCase();
  if (!VOCABS.includes(v)) throw new Error(`unknown units vocabulary "${vocabulary}" (use ${VOCABS.join(', ')})`);
  const row = lookup(nfUnits);
  if (!row) return undefined;
  const out = row[v];
  return out == null ? undefined : out;
}

/**
 * Vocabulary → NF units enum name. Without a vocabulary every one is tried in
 * the order nf, udmi, dbo, symbol, bacnet.
 * @param {string|number|null|undefined} s
 * @param {Vocabulary} [vocabulary]
 * @returns {string|undefined}
 */
function fromVocab(s, vocabulary) {
  if (s == null) return undefined;
  if (typeof s === 'string' && s.trim() === '') return undefined;
  if (vocabulary == null) {
    for (const v of ['nf', 'udmi', 'dbo', 'symbol', 'bacnet']) {
      const r = fromVocab(s, /** @type {Vocabulary} */ (v));
      if (r !== undefined) return r;
    }
    return undefined;
  }
  const v = String(vocabulary).toLowerCase();
  let row;
  switch (v) {
    case 'nf': row = typeof s === 'number' ? null : lookup(s); break;
    case 'proto': row = lookup(typeof s === 'number' ? s : Number(String(s).trim())); break;
    case 'udmi': row = byUdmiKey.get(udmiKey(s)); break;
    case 'dbo': row = byDbo.get(String(s).trim().toLowerCase()); break;
    case 'symbol': {
      const k = String(s).trim();
      row = bySymbol.get(k) || bySymbolLower.get(k.toLowerCase());
      break;
    }
    case 'bacnet': {
      const n = typeof s === 'number' ? s : (/^\s*\d+\s*$/.test(String(s)) ? Number(s) : NaN);
      row = byBacnet.get(n);
      break;
    }
    default:
      throw new Error(`unknown units vocabulary "${vocabulary}" (use ${VOCABS.join(', ')})`);
  }
  return row ? row.nf : undefined;
}

module.exports = { UNITS, VOCABS, lookup, toVocab, fromVocab };
