// Config file locations (docs/internals.md "Configuration files"). Pure.

export const DIRS = {
  connections: 'local/connections/',
  integrations: 'local/integrations/',
  secrets: 'local/secrets/',
  protocols: 'local/protocols/',
  state: 'local/state/',
};

export const PROFILE_SCHEMA_PATH = 'lib/connection/profile.schema.json';

export const connectionPath = (id) => `${DIRS.connections}${id}.json`;
export const integrationPath = (id) => `${DIRS.integrations}${id}.json`;
export const statePath = (id) => `${DIRS.state}${id}.json`;

const PEM_NAMES = { 'tls.ca': 'ca.pem', 'tls.cert': 'cert.pem', 'tls.key': 'key.pem' };

/**
 * secretRef for a connection field: "<connId>/<name>", e.g. emqx-prod/password, emqx-prod/ca.pem.
 * The file lives at local/secrets/<secretRef>.
 */
export function secretRefFor(connId, fieldPath) {
  const name = PEM_NAMES[fieldPath] || fieldPath.replace(/\./g, '-');
  return `${connId}/${name}`;
}

export const secretFilePath = (ref) => `${DIRS.secrets}${String(ref).replace(/^\/+/, '').replace(/\.\.+/g, '.')}`;

/** id from "local/connections/<id>.json" */
export function idFromPath(path, dir) {
  const p = String(path).replace(/^\/+/, '');
  if (!p.startsWith(dir)) return null;
  const rest = p.slice(dir.length);
  if (rest.includes('/')) return null;
  const m = rest.match(/^(.+)\.json$/);
  return m ? m[1] : null;
}

/** Safe file name for an imported protocol: keeps [a-z0-9._-], forces .yaml/.yml/.json */
export function protocolFileName(name) {
  let base = String(name || 'protocol').split(/[\\/]/).pop().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+/, '');
  if (!/\.(ya?ml|json)$/.test(base)) base += '.yaml';
  return base || 'protocol.yaml';
}
