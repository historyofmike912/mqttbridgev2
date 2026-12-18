// In-browser mock of the NF files API and the admin hook, for static/dev.html.
// It patches window.fetch, so the real api.mjs code path (StartHook -> poll results) is exercised.

const APP_ID = 'nf-mqtt-bridge';
const ADMIN_UUID = '3f1c2a9e-0b7d-4c55-9a51-6c1f0d2e8b10';

if (!new URLSearchParams(location.search).get('applicationId')) {
  const q = new URLSearchParams(location.search);
  q.set('applicationId', APP_ID);
  q.set('token', 'dev-token');
  history.replaceState(null, '', `${location.pathname}?${q}${location.hash}`);
}

// ------------------------------------------------------------------ seed data

const SPARKPLUG_YAML = `apiVersion: nf.mqtt/v1
kind: ProtocolDefinition
metadata:
  id: sparkplug-b
  name: "Sparkplug B 3.0"
  version: 1.0.0
  description: "Eclipse Sparkplug B 3.0, host and edge, spec-correct"
parameters:
  - name: group_id
    type: string
    label: "Group ID"
    default: "NF"
    required: true
    pattern: "^[A-Za-z0-9_-]+$"
  - name: edge_node_id
    type: string
    label: "Edge node ID"
    roles: [edge]
    default: "{{ site.id }}"
  - name: primary_host_id
    type: string
    label: "Primary host ID"
    advanced: true
connection:
  protocolVersions: ["3.1.1", "5"]
codecs:
  spb: {type: sparkplug_b, compression: none}
roles:
  host:
    behaviors: {sequence: {}, alias_table: {}, session_death: {}}
    identity:
      layer: "hpl:sparkplug:{{ integration.id }}"
    inbound:
      - name: data
        topic: "{ns}/{group}/{type:NDATA|DDATA|NBIRTH|DBIRTH}/{node}/{device?}"
        codec: spb
        kind: data
        foreach: {path: "{{ msg.metrics }}", as: m}
        point:
          key: "{{ t.group & '/' & t.node & '/' & t.device & '/' & m.name }}"
          value: "{{ m.value }}"   # typed
  edge:
    behaviors: {scheduler: {interval: 60s}, birth_certificates: {}, sequence: {}}
    outbound:
      - name: dbirth
        trigger: [birth]
        topic: "spBv1.0/{{ params.group_id }}/DBIRTH/{{ params.edge_node_id }}/{{ group.device }}"
        codec: spb
      - name: ddata
        trigger: [cov, interval]
        topic: "spBv1.0/{{ params.group_id }}/DDATA/{{ params.edge_node_id }}/{{ group.device }}"
        codec: spb
        payload:
          timestamp: "{{ now }}"
          metrics:
            - $each: "{{ points }}"
              $as: p
              name: "{{ p.externalName }}"
              value: "{{ p.value }}"
fixtures:
  - name: ddata-basic
    role: host
    inbound: {topic: spBv1.0/G/DDATA/N/D, payload: {timestamp: 1, seq: 4, metrics: [{name: SAT, datatype: 9, value: 13.4}]}}
    expect: {points: [{key: "G/N/D/SAT", value: 13.4}]}
`;

const UDMI_YAML = `apiVersion: nf.mqtt/v1
kind: ProtocolDefinition
metadata: {id: udmi, name: "UDMI 1.5", version: 1.2.0, description: "UDMI 1.5.2 gateway and backend"}
parameters:
  - {name: registry_id, type: string, label: "Registry ID", required: true}
  - {name: sample_rate_sec, type: integer, label: "Sample rate (s)", default: 60, minimum: 1, maximum: 3600, roles: [edge]}
  - {name: units, type: enum, enum: [udmi, dbo], default: udmi, advanced: true}
roles:
  edge:
    outbound:
      - name: pointset
        topic: "/r/{{ params.registry_id }}/d/{{ group.device }}/events/pointset"
        payload:
          version: "1.5.2"
          timestamp: "{{ $ts(now) }}"
          points:
            $eachMap: "{{ points }}"
            $as: p
            $key: "{{ p.externalName }}"
            $value: {present_value: "{{ p.value }}"}
      - name: state
        trigger: [event:config, connect]
        topic: "/r/{{ params.registry_id }}/d/{{ group.device }}/state"
    inbound:
      - name: config
        topic: "/r/{registry}/d/{device}/config"
        kind: [config, write]
`;

const SDLT_YAML = `apiVersion: nf.mqtt/v1
kind: ProtocolDefinition
metadata: {id: ms-sdlt, name: "Microsoft SDLT", version: 0.9.0}
extends: null
parameters:
  - {name: site, type: string, required: true, label: "Site code"}
  - {name: shape, type: enum, enum: [a, b, c, d], default: c, label: "Payload shape"}
  - {name: heartbeat, type: duration, default: 60s, label: "Heartbeat"}
connection: {protocolVersions: ["3.1.1"], minQos: 1, retain: forbidden}
roles:
  edge:
    export: {pin: true, collisions: withhold}
    outbound:
      - name: telemetry
        topic: "{{ params.site }}/{{ group.device }}"
        qos: 1
validation:
  - {rule: forbidden_chars, path: "$..Datapoint", chars: " ?=\\",\\n\\r"}
  - {rule: numeric, path: "$..Value"}
`;

const BUNDLED = [
  { path: 'protocols/sparkplug-b.yaml', text: SPARKPLUG_YAML, entry: {
    id: 'sparkplug-b', name: 'Sparkplug B 3.0', version: '1.0.0', valid: true, errors: [], roles: ['host', 'edge'],
    description: 'Eclipse Sparkplug B 3.0, host and edge, spec-correct',
    parameters: [
      { name: 'group_id', type: 'string', label: 'Group ID', default: 'NF', required: true, pattern: '^[A-Za-z0-9_-]+$' },
      { name: 'edge_node_id', type: 'string', label: 'Edge node ID', roles: ['edge'], default: '{{ site.id }}' },
      { name: 'primary_host_id', type: 'string', label: 'Primary host ID', advanced: true },
    ],
    connection: { protocolVersions: ['3.1.1', '5'] },
    definition: { roles: { host: { inbound: [{ name: 'data' }] }, edge: { outbound: [{ name: 'dbirth' }, { name: 'ddata' }], inbound: [{ name: 'dcmd' }] } } },
  } },
  { path: 'protocols/udmi.yaml', text: UDMI_YAML, entry: {
    id: 'udmi', name: 'UDMI 1.5', version: '1.2.0', valid: true, errors: [], roles: ['host', 'edge'],
    parameters: [
      { name: 'registry_id', type: 'string', label: 'Registry ID', required: true },
      { name: 'sample_rate_sec', type: 'integer', label: 'Sample rate (s)', default: 60, minimum: 1, maximum: 3600, roles: ['edge'] },
      { name: 'units', type: 'enum', enum: ['udmi', 'dbo'], default: 'udmi', advanced: true },
    ],
    connection: {},
    definition: { roles: { host: { inbound: [{ name: 'pointset' }] }, edge: { outbound: [{ name: 'pointset' }, { name: 'state' }], inbound: [{ name: 'config' }] } } },
  } },
  { path: 'protocols/examples/ms-sdlt.yaml', text: SDLT_YAML, entry: {
    id: 'ms-sdlt', name: 'Microsoft SDLT', version: '0.9.0', valid: true, errors: [], roles: ['edge'],
    parameters: [
      { name: 'site', type: 'string', required: true, label: 'Site code' },
      { name: 'shape', type: 'enum', enum: ['a', 'b', 'c', 'd'], default: 'c', label: 'Payload shape' },
      { name: 'heartbeat', type: 'duration', default: '60s', label: 'Heartbeat' },
    ],
    connection: { protocolVersions: ['3.1.1'], minQos: 1, retain: 'forbidden' },
    definition: { roles: { edge: { outbound: [{ name: 'telemetry' }] } } },
  } },
];

const files = new Map();
const mtimes = new Map();
function put(path, text) { files.set(path, text); mtimes.set(path, Date.now()); }

put('app.json', '{"name":"nf-mqtt-bridge"}');
put('package.json', '{"name":"nf-mqtt-bridge","version":"0.1.0"}');
put('logo.svg', '<svg/>');
for (const b of BUNDLED) put(b.path, b.text);
put('local/protocols/broken.yaml', 'apiVersion: nf.mqtt/v1\nkind: ProtocolDefinition\nmetadata:\n  id: broken-demo\n  version: 0.0.1\nroles: {}\n');
put('local/connections/emqx-prod.json', JSON.stringify({
  id: 'emqx-prod', name: 'EMQX prod', provider: 'emqx', protocolVersion: '5', transport: 'tls', host: 'broker.example.com', port: 8883,
  clientId: 'nf-{{ site.id }}-{{ integration.id }}', keepalive: 60, clean: true, username: 'nf',
  password: { secretRef: 'emqx-prod/password' }, tls: { ca: { secretRef: 'emqx-prod/ca.pem' }, minVersion: 'TLSv1.2' },
  publish: { qos: 1, retain: false }, emqx: { authMode: 'password' },
}, null, 2));
put('local/connections/iothub.json', JSON.stringify({
  id: 'iothub', name: 'Azure IoT Hub (HQ)', provider: 'azure-iot-hub', protocolVersion: '3.1.1', transport: 'tls', host: 'hq-hub.azure-devices.net', port: 8883,
  azureIotHub: { hostName: 'hq-hub.azure-devices.net', deviceId: 'nf-gw-01', authMode: 'sas', sharedAccessKey: { secretRef: 'iothub/azureIotHub-sharedAccessKey' } },
}, null, 2));
put('local/secrets/emqx-prod/password', 's3cret');
put('local/secrets/emqx-prod/ca.pem', '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
put('local/secrets/iothub/azureIotHub-sharedAccessKey', 'a2V5');
put('local/integrations/electracom-hv.json', JSON.stringify({
  id: 'electracom-hv', name: 'Electracom HV', enabled: true, protocol: { id: 'udmi', version: '^1' }, role: 'edge', connection: 'emqx-prod',
  params: { registry_id: 'HV' }, select: { layer: 'model', query: { field: { property: 'equipRef', exists: true } } },
  readOnly: false, writePolicy: { lifetime: '30m', onLocalOverride: 'yield' },
  mapping: {
    assets: [
      { device: 'ahu-1003001', match: { equipRef: 'AHU-1003001' }, site: 'hv', floor: '03', guid: 'ifc://2N1qx4', room: 'B2-01' },
      { device: 'fcu-1003014', match: { equipRef: 'FCU-1003014' }, site: 'hv', floor: '03', guid: 'ifc://3K9pq1', room: 'B2-14' },
    ],
    pointTemplates: [
      { subtype: 'AHU', match: { class: 'supplyAirTemp' }, name: 'supply_air_temperature_sensor', writable: false },
      { subtype: 'AHU', match: { class: 'supplyAirTempSp' }, name: 'supply_air_temperature_setpoint', writable: true },
    ],
  },
  pinned: { '6f1d…a01': 'supply_air_temperature_sensor', '6f1d…a02': { name: 'supply_air_temperature_setpoint', since: Date.now() - 86400e3 * 12 } },
  overrides: {}, validate: 'warn',
}, null, 2));
put('local/integrations/sdlt-ms.json', JSON.stringify({
  id: 'sdlt-ms', name: 'Microsoft SDLT', enabled: false, protocol: { id: 'ms-sdlt', version: '^0' }, role: 'edge', connection: 'iothub',
  params: { site: 'RED-B44', shape: 'c' }, readOnly: true, mapping: { assets: [], pointTemplates: [] }, pinned: {},
}, null, 2));
put('local/state/sdlt-ms.json', JSON.stringify({ pinned_names: { 'uuid-1': { name: 'RED-B44.AHU1.SAT', since: Date.now() - 3600e3 } } }));

// ------------------------------------------------------------------ admin handlers

const started = Date.now();
const messages = [];
const audit = [];
function tick() {
  const now = Date.now();
  messages.unshift({ ts: now, dir: 'out', topic: '/r/HV/d/ahu-1003001/events/pointset', integration: 'electracom-hv', bytes: 412, payload: { version: '1.5.2', points: { supply_air_temperature_sensor: { present_value: +(12 + Math.random() * 2).toFixed(2) } } } });
  if (Math.random() < 0.3) messages.unshift({ ts: now, dir: 'in', topic: '/r/HV/d/fcu-1003014/config', integration: 'electracom-hv', bytes: 188, payload: { pointset: { points: { zone_air_temperature_setpoint: { set_value: 21.5 } } } } });
  if (Math.random() < 0.2) audit.unshift({ ts: now, integration: 'electracom-hv', device: 'fcu-1003014', point: 'zone_air_temperature_setpoint', value: 21.5, priority: 10, command: 'mqtt:electracom-hv:fcu-1003014', value_state: ['applied', 'updating', 'overridden'][Math.floor(Math.random() * 3)] });
  messages.length = Math.min(messages.length, 200);
  audit.length = Math.min(audit.length, 200);
}
for (let i = 0; i < 12; i++) tick();
setInterval(tick, 2500);

function readJson(path) { try { return JSON.parse(files.get(path)); } catch { return null; } }
function listJson(dir) { return [...files.keys()].filter((p) => p.startsWith(dir) && p.endsWith('.json')).map(readJson).filter(Boolean); }

function protocolList() {
  const local = [...files.keys()].filter((p) => p.startsWith('local/protocols/')).map((path) => {
    const text = files.get(path);
    const id = (text.match(/^\s*id:\s*([\w-]+)/m) || [])[1] || path;
    const version = (text.match(/^\s*version:\s*([\w.-]+)/m) || [])[1] || '0.0.0';
    const name = ((text.match(/^\s*name:\s*"?([^"\n]+)"?/m) || [])[1] || id).trim();
    const roles = ['host', 'edge'].filter((r) => new RegExp(`^\\s+${r}:`, 'm').test(text));
    const valid = roles.length > 0 && /apiVersion:\s*nf\.mqtt\/v1/.test(text);
    return { id, name, version, source: 'local', path, valid, errors: valid ? [] : [{ path: 'roles', message: 'at least one of host / edge is required' }], roles, parameters: [], connection: {}, definition: { roles: Object.fromEntries(roles.map((r) => [r, { outbound: [] }])) } };
  });
  return [...BUNDLED.map((b) => ({ ...b.entry, source: 'bundled', path: b.path })), ...local];
}

function validateText(content) {
  const errors = [];
  if (!/apiVersion:\s*nf\.mqtt\/v1/.test(content)) errors.push({ path: 'apiVersion', message: 'must be "nf.mqtt/v1"' });
  if (!/kind:\s*ProtocolDefinition/.test(content)) errors.push({ path: 'kind', message: 'must be "ProtocolDefinition"' });
  const id = (content.match(/^\s*id:\s*([\w-]+)/m) || [])[1];
  if (!id) errors.push({ path: 'metadata.id', message: 'required' });
  if (!/^\s+(host|edge):/m.test(content)) errors.push({ path: 'roles', message: 'at least one of host / edge is required' });
  return { valid: errors.length === 0, errors, id, fixtures: [{ name: 'render', ok: errors.length === 0 }] };
}

const handlers = {
  status() {
    const conns = listJson('local/connections/');
    const ints = listJson('local/integrations/');
    const secs = (Date.now() - started) / 1000;
    return {
      engine: { state: 'running', since: started },
      connections: conns.map((c) => {
        const used = ints.some((i) => i.enabled && i.connection === c.id);
        const bad = /bad|invalid/.test(c.host || '');
        return {
          id: c.id, name: c.name, provider: c.provider,
          state: !used ? 'stopped' : bad ? 'tls_error' : 'connected', reason: bad ? 'certificate has expired' : null,
          since: started - 3600e3, received: Math.floor(secs * 0.4), sent: Math.floor(secs * 2.1), errors: bad ? 7 : 0,
          lastError: bad ? 'tls: certificate has expired' : null,
          credentialExpiresAt: c.provider === 'azure-iot-hub' ? Date.now() + 42 * 60e3 : c.provider === 'emqx' ? Date.now() + 3 * 86400e3 : null,
        };
      }),
      integrations: ints.map((i) => ({
        id: i.id, name: i.name, state: i.enabled ? 'running' : 'disabled', role: i.role, protocol: i.protocol?.id, connection: i.connection,
        points: i.enabled ? 214 : 0, lastPublish: i.enabled ? Date.now() - 4000 : null, lastInbound: i.enabled ? Date.now() - 65000 : null, errors: 0,
      })),
      messages: messages.slice(0, 200),
      audit: audit.slice(0, 200),
    };
  },
  'list-protocols': () => protocolList(),
  'export-protocol'({ id, flatten }) {
    const p = protocolList().find((x) => x.id === id);
    if (!p) throw new Error(`unknown protocol ${id}`);
    const text = files.get(p.path) || '';
    return { yaml: flatten ? `# flattened export of ${id}\n${text}` : text };
  },
  validate({ content, integration }) {
    if (content) return validateText(content);
    if (integration) return { valid: true, errors: [], warnings: [{ message: '3 points have no matching point template; they are exported with derived names' }] };
    return { valid: true, errors: [] };
  },
  // Rough stand-in for the real check (lib/engine/draft.js): text checks, fixtures by name.
  'check-draft'({ content }) {
    const lines = String(content || '').split('\n');
    const lineOf = (re) => { const i = lines.findIndex((l) => re.test(l)); return i >= 0 ? i + 1 : undefined; };
    const v = validateText(content || '');
    const errors = v.errors.map((e) => ({ ...e, line: lineOf(new RegExp(`^\\s*${e.path.split('.').pop()}:`)) || 1 }));
    // a "{{" with no "}}" after it (flow-style YAML such as `{a: {b: 1}}` is not a template)
    const unclosed = lines.findIndex((l) => /\{\{(?![\s\S]*\}\})/.test(l));
    if (unclosed >= 0) errors.push({ path: '', message: 'unterminated "{{" in a template', line: unclosed + 1 });
    const id = v.id;
    const version = (String(content).match(/^\s*version:\s*([\w.-]+)/m) || [])[1];
    const name = ((String(content).match(/^\s*name:\s*"?([^"\n]+)"?/m) || [])[1] || '').trim();
    const start = lineOf(/^fixtures:/);
    const fixtures = [];
    if (start && !errors.length) {
      for (let i = start; i < lines.length; i++) {
        const m = lines[i].match(/^ {2}- name:\s*(\S+)/);
        if (!m) continue;
        const block = lines.slice(i, lines.findIndex((l, j) => j > i && /^ {2}- /.test(l)) >>> 0 || lines.length);
        const topic = ((block.join('\n').match(/topic:\s*"?([^"\n,}]+)/) || [])[1] || '').trim();
        const route = ((block.join('\n').match(/route:\s*(\S+)/) || [])[1] || '').trim();
        const inbound = /inbound:/.test(block.join('\n'));
        fixtures.push({ name: m[1], ok: !/fail/.test(m[1]), role: 'edge', route, diff: /fail/.test(m[1]) ? ['payload.value: expected 1, got 2'] : [], errors: [], line: i + 1,
          actual: inbound ? { matched: [route], writes: [{ uuid: '00000000-0000-4000-8000-000000000001', target: 'zone-4-lights', device: 'lc-2', value: 1, relinquish: false }] }
            : { messages: [{ topic: topic || 'mock/topic', payload: { value: 21.5, ts: new Date(0).toISOString() }, qos: 1, retain: false, valid: true, bytes: 42 }] } });
      }
    }
    const taken = protocolList().some((p) => p.id === id && p.version === version);
    const warnings = taken ? [{ path: 'metadata.version', code: 'W_REPLACES_LOCAL', message: `${id} ${version} is already saved; saving replaces it.`, line: lineOf(/^\s*version:/) }] : [];
    if (!fixtures.length && !errors.length) warnings.push({ path: 'fixtures', message: 'no fixtures: add one per route', line: start });
    return { ok: !errors.length && fixtures.every((f) => f.ok), valid: !errors.length, metadata: { id, name, version }, errors, warnings, routes: [], fixtures };
  },
  'import-protocol'({ content, filename }) {
    const v = validateText(content);
    const path = `local/protocols/${filename}`;
    put(path, content);
    return { ok: true, valid: v.valid, errors: v.errors, path, id: v.id };
  },
  'mapping-import'({ xlsx }) {
    // the real action reads CSV and .xlsx with lib/mapping; the browser mock has no reader
    throw new Error(xlsx ? 'the dev mock cannot read .xlsx files; run the UI against the app, or import the tabs saved as CSV' : 'mapping-import is not mocked; the UI reads CSV files itself');
  },
  fixtures({ id }) {
    if (id === 'broken-demo') return { results: [] };
    return {
      results: [
        { name: 'ddata-basic', role: 'host', route: 'data', ok: true },
        { name: 'pointset-render', role: 'edge', route: 'pointset', ok: id !== 'udmi', diff: id === 'udmi' ? { expected: { topic: '/r/ZZ-TEST/d/AHU-1/events/pointset', payload: { points: { sat: { present_value: 13.4 } } } }, actual: { topic: '/r/ZZ-TEST/d/AHU-1/events/pointset', payload: { points: { sat: { present_value: 13.41 } } } } } : undefined },
        { name: 'config-write', role: 'edge', route: 'config', ok: id !== 'udmi', errors: id === 'udmi' ? [{ path: 'expect.writes[0].value', message: 'expected 21.5, got undefined' }] : [] },
      ],
    };
  },
  'test-connection'({ connection }) {
    const c = readJson(`local/connections/${connection}.json`) || {};
    const bad = /bad|invalid/.test(c.host || '');
    const stages = [
      { stage: 'dns', ok: true, ms: 12, detail: `${c.host} → 203.0.113.10` },
      { stage: 'tcp', ok: true, ms: 31, detail: `connected to ${c.host}:${c.port}` },
      { stage: 'tls', ok: !bad, ms: 88, detail: bad ? 'certificate has expired (notAfter 2026-09-30)' : 'TLSv1.3, verified, ALPN mqtt' },
    ];
    if (!bad) stages.push({ stage: 'connack', ok: true, ms: 40, detail: 'CONNACK 0 (accepted), session present: false' }, { stage: 'suback', ok: true, ms: 18, detail: 'granted QoS 1' }, { stage: 'echo', ok: true, ms: 22, detail: 'round trip on nf-test/echo/…' });
    return { ok: !bad, stages };
  },
  preview({ integration, device, inbound }) {
    const it = readJson(`local/integrations/${integration}.json`);
    if (!it) throw new Error(`no integration ${integration}`);
    if (inbound) {
      const pts = inbound.payload?.pointset?.points || {};
      return {
        routes: ['config'],
        points: [],
        writes: Object.entries(pts).map(([k, v]) => ({ target: k, device: (inbound.topic.split('/')[4] || '?'), value: v.value ?? v.set_value ?? null, relinquish: (v.value ?? v.set_value) == null, priority: 10, refused: it.readOnly ? 'integration is read-only' : undefined })),
      };
    }
    const devices = device ? [device] : (it.mapping?.assets || []).map((a) => a.device).concat(['ahu-1003001']).slice(0, 3);
    return {
      publishes: [...new Set(devices)].map((d, i) => ({
        route: 'pointset', topic: `/r/${it.params?.registry_id || 'X'}/d/${d}/events/pointset`, qos: 1, retain: false, bytes: 260 + i * 40,
        valid: i !== 1, issues: i === 1 ? [{ rule: 'json_schema', path: '$.points.zone_air_temperature_sensor.present_value', message: 'must be number (got null: point is stale)' }] : [],
        payload: { version: '1.5.2', timestamp: new Date().toISOString(), points: { supply_air_temperature_sensor: { present_value: 13.4 }, zone_air_temperature_sensor: { present_value: i === 1 ? null : 21.2 } } },
      })),
    };
  },
  reload: () => ({ ok: true, restarted: [] }),
  docs: () => ({ markdown: '# AGENTS.md\n(mock)' }),
};

// ------------------------------------------------------------------ fetch shim

const runs = new Map();
let pidSeq = 1;
const realFetch = window.fetch.bind(window);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const unb64 = (s) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
const latency = () => new Promise((r) => setTimeout(r, 40 + Math.random() * 120));

window.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/v1/apps')) return realFetch(input, init);
  await latency();
  const method = (init.method || 'GET').toUpperCase();
  const path = url.pathname;
  const body = init.body ? JSON.parse(init.body) : undefined;
  const base = `/api/v1/apps/${APP_ID}`;
  if (window.__mockFail401) return json(401, { message: 'unauthenticated' });

  if (path === base && method === 'GET') {
    return json(200, { applications: [{ id: APP_ID, name: 'nf-mqtt-bridge', hooks: [{ id: ADMIN_UUID, name: 'admin' }, { id: 'aa-engine', name: 'engine' }], files: [...files.keys()].map((p) => ({ path: '/' + p, size: String(files.get(p).length), mtime: new Date(mtimes.get(p)).toISOString() })) }], totalCount: 1 });
  }
  if (path.startsWith(`${base}/files/`)) {
    const p = decodeURIComponent(path.slice(`${base}/files/`.length));
    if (method === 'GET') return files.has(p) ? json(200, { data: b64(files.get(p)), totalCount: String(files.get(p).length) }) : json(500, { code: 13, message: 'error reading file' });
    if (method === 'POST') { put(p, unb64(body)); return json(200, {}); }
    if (method === 'DELETE') { files.delete(p); return json(200, {}); }
  }
  if (path === `${base}/restart` && method === 'PATCH') return json(200, {});
  if (path === `${base}/hooks/${ADMIN_UUID}` && method === 'POST') {
    const pid = String(pidSeq++);
    const args = body.json ? JSON.parse(body.json) : body;
    const h = handlers[body.action];
    let rec;
    try {
      if (!h) throw new Error(`unknown action ${body.action}`);
      rec = { state: 'STATE_SUCCESS', returnValue: JSON.stringify(await h(args)) };
    } catch (e) {
      rec = { state: 'STATE_ERROR', error: { message: e.message } };
    }
    runs.set(pid, { ...rec, readyAt: Date.now() + 80 + Math.random() * 300 });
    return json(200, { pid, groups: [''] });
  }
  if (path === `${base}/hooks/${ADMIN_UUID}/results` && method === 'GET') {
    const pid = url.searchParams.get('pid');
    const r = runs.get(pid);
    if (!r) return json(200, { results: [] });
    if (Date.now() < r.readyAt) return json(200, { results: [{ pid, state: 'STATE_RUNNING' }] });
    return json(200, { results: [{ pid, group: '', state: r.state, returnValue: r.returnValue, error: r.error }], totalCount: '1' });
  }
  if (path === `${base}/hooks/${ADMIN_UUID}/events`) return json(200, { events: [{ message: 'mock hook log line' }] });
  return json(404, { code: 5, message: `mock: no route for ${method} ${path}` });
};

window.__mock = { files, handlers };
