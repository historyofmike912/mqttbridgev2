// Config domain layer over api.mjs: connections, integrations, secrets, protocols.

import { admin, files } from './api.mjs';
import {
  DIRS, PROFILE_SCHEMA_PATH, connectionPath, integrationPath, idFromPath, secretFilePath, secretRefFor, statePath,
} from './lib/paths.mjs';
import { FALLBACK_PROFILE_SCHEMA } from './lib/providers.mjs';
import { getPath, setPath } from './lib/schema-form.mjs';

const YAML_CDN = 'https://cdn.jsdelivr.net/npm/yaml@2.6.1/+esm';
let yamlMod = null;
export async function parseYaml(text) {
  if (!yamlMod) yamlMod = await import(YAML_CDN);
  return yamlMod.parse(text);
}

async function loadDir(dir) {
  const list = await files.list(dir);
  const out = [];
  const errors = [];
  await Promise.all(list.map(async (f) => {
    const id = idFromPath(f.path, dir);
    if (!id) return;
    try {
      const obj = await files.readJson(f.path, null);
      if (obj) out.push({ ...obj, id: obj.id || id, _file: f.path });
    } catch (e) {
      errors.push({ id, path: f.path, message: e.message });
    }
  }));
  out.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
  return { items: out, errors };
}

const strip = (o) => {
  const { _file, ...rest } = o;
  return rest;
};

// ---------------------------------------------------------------- connections

export const loadConnections = () => loadDir(DIRS.connections);

export async function loadProfileSchema() {
  try {
    const s = await files.readJson(PROFILE_SCHEMA_PATH, null);
    if (s && s.properties) return { schema: s, fallback: false };
  } catch { /* fall through */ }
  return { schema: FALLBACK_PROFILE_SCHEMA, fallback: true };
}

/** Set of existing secret refs (paths relative to local/secrets/). */
export async function listSecrets() {
  const list = await files.list(DIRS.secrets);
  return new Set(list.map((f) => f.path.slice(DIRS.secrets.length)));
}

/**
 * Save a connection profile. `pendingSecrets` maps field path -> string content (write) or null (clear).
 * Secret files are written first so the profile never references a missing file.
 */
export async function saveConnection(profile, pendingSecrets = {}) {
  const p = structuredClone(strip(profile));
  for (const [field, content] of Object.entries(pendingSecrets)) {
    const existing = getPath(p, field);
    const ref = (existing && existing.secretRef) || secretRefFor(p.id, field);
    if (content === null) {
      try { await files.remove(secretFilePath(ref)); } catch { /* already gone */ }
      setPath(p, field, undefined);
    } else {
      await files.write(secretFilePath(ref), content);
      setPath(p, field, { secretRef: ref });
    }
  }
  await files.writeJson(connectionPath(p.id), p);
  return p;
}

export async function deleteConnection(id) {
  const secrets = await files.list(`${DIRS.secrets}${id}/`);
  for (const s of secrets) { try { await files.remove(s.path); } catch { /* ignore */ } }
  await files.remove(connectionPath(id));
}

// ---------------------------------------------------------------- integrations

export const loadIntegrations = () => loadDir(DIRS.integrations);

export async function saveIntegration(it) {
  const obj = strip(structuredClone(it));
  await files.writeJson(integrationPath(obj.id), obj);
  return obj;
}

export const deleteIntegration = (id) => files.remove(integrationPath(id));

/** Runtime state file (behaviors' KV store), or null. */
export const loadState = (id) => files.readJson(statePath(id), null);
export const saveState = (id, obj) => files.writeJson(statePath(id), obj);

// ---------------------------------------------------------------- protocols

/** list-protocols, normalised to an array of entries. */
export async function listProtocols() {
  const r = await admin('list-protocols');
  const list = Array.isArray(r) ? r : r?.protocols || [];
  return list.map((p) => ({ ...p, source: p.source || (String(p.path || '').startsWith('local/') ? 'local' : 'bundled') }));
}

const detailCache = new Map();

/**
 * Protocol details needed by the integration form: roles, parameters, connection constraints.
 * Uses the list entry when it already carries them; otherwise exports the flattened YAML and parses it.
 */
export async function protocolDetail(entry) {
  if (!entry) return null;
  if (entry.roles && entry.parameters) return entry;
  const key = `${entry.id}@${entry.version}`;
  if (detailCache.has(key)) return detailCache.get(key);
  let def = null;
  try {
    const yaml = await exportProtocol(entry.id, { version: entry.version, flatten: true });
    def = await parseYaml(yaml);
  } catch {
    try {
      if (entry.path) def = await parseYaml(await files.read(entry.path));
    } catch { def = null; }
  }
  const detail = { ...entry, definition: def, parameters: def?.parameters || [], connection: def?.connection || {} };
  if (def?.roles) detail.roles = Object.keys(def.roles).filter((r) => r === 'host' || r === 'edge');
  detailCache.set(key, detail);
  return detail;
}

export function clearProtocolCache() { detailCache.clear(); }

export async function exportProtocol(id, { version, flatten = false } = {}) {
  const r = await admin('export-protocol', { id, version, flatten });
  if (typeof r === 'string') return r;
  return r?.yaml ?? r?.content ?? r?.text ?? '';
}

/** Read a protocol's source file (bundled or local) as text. */
export async function readProtocolSource(entry) {
  if (entry.path) {
    try { return await files.read(entry.path); } catch { /* fall back */ }
  }
  return exportProtocol(entry.id, { version: entry.version, flatten: false });
}

export const deleteLocalProtocol = (path) => files.remove(path);
