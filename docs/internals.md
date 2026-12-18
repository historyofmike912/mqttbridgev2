# Internals and module contracts

This document is the shared contract between modules. Change it **before** changing an interface, and keep it in sync with the code.

**Conventions:**
- Plain JavaScript, CommonJS (`require` / `module.exports`), Node ≥ 20. NF runs Node 22.
- JSDoc types live in `lib/types.js`. There is no build step, because NF clones the repo and runs it as-is.
- `lib/**` must not import `@normalframework/applications-sdk`. All NF access goes through the `nf` adapter (§6), which keeps `lib/` testable with `lib/nf/fake.js`.
- Async APIs return Promises. Errors are `Error` objects with a `code` string where it is useful (e.g. `E_TEMPLATE`, `E_SCHEMA`).
- Logging goes through an injected `log` object with `{debug, info, warn, error}(msg, fields?)`. Never use `console.*` in `lib/`.
- Time comes from an injected `clock` (`{now(): ms, setTimeout, clearTimeout, setInterval, clearInterval}`) so tests can use fake timers. The default is `lib/clock.js`.

## Module ownership and APIs

### 1. `lib/template` — expressions and payload templates
```js
const { compileValue, compileTemplate, render, registerFunctions } = require('./lib/template');
// compileValue('{{ a + 1 }}') -> Compiled   (handles §5.1 interpolation; literal strings compile to constants)
// compileTemplate(anyJsonValue, {functions}) -> Compiled   (handles §5.2 directives)
// await compiled.evaluate(context) -> value  (undefined allowed)
// registerFunctions(map)  // global function library (§5.4); lib/template/functions.js registers the built-ins
```
- Compile once and cache. A compile error throws `E_TEMPLATE` with `{path, expr, message}`. `path` is the JSON path inside the definition, e.g. `roles.edge.outbound[0].payload.points`.
- **Evaluation is async**, because JSONata 2.x is async.
- Definition `functions:` macros are passed to `compileTemplate(…, {functions})` per definition. Behaviors' `functions()` go in `{extraFunctions}`.
- Expression-only fields (`when`, `foreach.path`, `key`, `select`) compile with `compileValue(v, {requireExpression: true})`.
- Document patches (`writes.patch`) **must** compile with `compileTemplate(tpl, {patch: true})`. Only then does `$delete` produce the `DELETE` sentinel; otherwise it behaves like `$omit`.
- With `$each`/`$eachMap`, `$if` filters per element.
- Tests are ESM (`import`) files that load the CommonJS lib modules, because vitest refuses `require('vitest')`.
- Units tables live in `lib/template/units.js`: NF enum name ↔ UDMI name ↔ DBO name ↔ symbol ↔ BACnet number. Derive them from gobac `src/udmi/units.go` and the BACnet engineering-units enum.

### 2. `lib/topic` — topic patterns
```js
const { compilePattern, renderTopic, filtersFor, dedupeFilters } = require('./lib/topic');
// compilePattern('{ns}/{group}/{type:NDATA|DDATA}/{node}/{device?}', {literals}) -> Pattern
//   pattern.match('spBv1.0/G/DDATA/N/D') -> {ns:'spBv1.0', group:'G', type:'DDATA', node:'N', device:'D'} | null
//   pattern.filter -> 'spBv1.0/+/+/+/#'   (MQTT subscription filter)
// renderTopic(compiledValue, ctx) -> string   (throws if result contains + or #)
// dedupeFilters(['a/+', 'a/#']) -> ['a/#']
```
`{{ expr }}` segments in patterns are rendered once, with `{params, integration, conn}`, before compiling. `compilePattern` is synchronous: it handles `opts.literals` and simple dotted paths in `opts.context`. For arbitrary expressions, use `await compilePatternAsync(pattern, ctx)`.

### 3. `lib/codecs`
```js
const codecs = require('./lib/codecs');
const c = codecs.create({type:'sparkplug_b', compression:'gzip'});
c.decode(buffer, {topic}) -> tree      // sync, throws E_DECODE
c.encode(tree, {topic}) -> Buffer      // sync, throws E_ENCODE
c.contentType                          // e.g. 'application/json'
```
Codec types: `json`, `text`, `raw`, `sparkplug_b`. The Sparkplug proto is vendored at `lib/codecs/sparkplug_b.proto` and loaded with protobufjs, with no codegen step.

### 4. `lib/protocol` — registry, loader, validation, fixtures
```js
const { ProtocolRegistry, validateDefinition, runFixtures } = require('./lib/protocol');
const reg = new ProtocolRegistry({dirs: ['protocols', 'local/protocols'], log});
await reg.load();                     // parse YAML/JSON, resolve `extends`, schema-validate, compile
reg.list() -> [{id, name, version, source: 'bundled'|'example'|'local', path, valid, errors: [...]}]
reg.get(id, version?) -> CompiledProtocol   // highest VALID matching version; E_INVALID if only invalid ones match
reg.resolve(def) -> def               // apply extends (used for integration overrides too)
validateDefinition(obj) -> {valid, errors: [{path, message}]}   // schema + compile check
await runFixtures(compiled, {behaviors}) -> [{name, ok, diff, errors}]
exportDefinition(id, {flatten}) -> string (YAML)
```
- `CompiledProtocol` holds the source definition plus compiled templates and patterns for every route, so the engine never compiles at message time.
- The JSON Schema is `protocols/schema/protocol.schema.json` (draft 2020-12), validated with ajv.
- `lib/protocol/merge.js` implements the §9 deep merge and is shared with integration `overrides`.
- `lib/protocol/rules.js` implements the §10 validation rules. `createRules(specs)` returns `{check, checkSync, reset}`. `check(payload, ctx)` is **async**, because `expr` rules use JSONata, and returns `[{rule, path, message, severity}]`. `checkSync` skips `expr` rules.
- `reg.check(def)` resolves, validates and compiles a definition without registering it; use it for protocol + integration `overrides`. Each `CompiledProtocol` provides `params(values)` (applies defaults; durations become ms), `withFunctions(extra)`, and per-route `bindPattern(ctx)` for patterns that contain `{{ }}`.
- Provider ids: `generic, aws-iot, azure-iot-hub, azure-event-grid, clearblade, hivemq, emqx`.
- `protocols/examples/` loads with `source: 'example'` (part of the library, usable by id); `schema/` is skipped. One bad file (YAML error, unknown behavior, missing base) is marked invalid with errors and never stops the load. Unknown behaviors are reported at `roles.<role>.behaviors.<name>` (the behavior registry's `get()` throws, so lookups go through `has()`/try).
- Behavior options and codec options may be `{{ }}` templates over `params`/`integration`; schema and option validation skip template-valued options (they are rendered per integration).

### 5. `lib/connection` — MQTT client, presets, credentials
```js
const { resolveConnection, MqttConnection, testConnection } = require('./lib/connection');
const resolved = await resolveConnection(profile, {secrets, log});
// -> {mqttOptions, url, credentialSource, topicMapper, locks: [{field, value, reason}], constraints}
const conn = new MqttConnection(resolved, {log, clock});
await conn.start();                    // connects; reconnects forever with backoff
conn.on('status', s => …)              // {state: 'connecting'|'connected'|'reconnecting'|'auth_failed'|'tls_error'|'stopped', reason, since, credentialExpiresAt}
conn.on('message', (topic, payloadBuf, packet) => …)   // topic already un-mapped (logical topic)
await conn.subscribe([{filter, qos}]); await conn.unsubscribe(filters)
await conn.publish(topic, buf, {qos, retain, properties})   // topic is the logical topic; topicMapper maps (e.g. IoT Hub)
conn.setWill({topic, payload: Buffer, qos, retain}) // takes effect on next (re)connect
await conn.reconnect('reason'); await conn.stop()
conn.stats() -> {state, sent, received, errors, inflight, lastError, connectedAt}
await testConnection(profile, {secrets, timeoutMs}) -> {ok, stages: [{stage:'dns'|'tcp'|'tls'|'connack'|'suback'|'echo', ok, ms, detail}]}
```
- **Presets:** `lib/connection/presets/<provider>.js` exports `{id, label, defaults, resolve(profile, ctx), locks(profile), constraints(profile)}`, where `ctx` = `{secrets, clock, clientId, get, getString}`.
- **Extra events:** `connect {sessionPresent}` and `disconnect {reason, kind: network|auth|tls|refresh|manual}`. The engine must **not** run onDisconnect release policies for `kind: refresh`, a proactive credential refresh that ends with a clean DISCONNECT so no Will is published.
- **Extra `stats()` fields:** `queued`, `reconnects`, `nextAttemptAt`, `subscriptions`, `credentialExpiresAt`.
- **Resubscribe:** MqttConnection resubscribes its own tracked filters whenever CONNACK has `sessionPresent: false`; mqtt.js `resubscribe` is off.
- **Errors:** `E_CONSTRAINT`, `E_PAYLOAD_TOO_LARGE`, `E_TOPIC_POLICY`, `E_SUBSCRIBE`.
- **Other exports:** `withEndpoint(resolved, {host, port})`, `createFileSecrets(dir)`, `createMemorySecrets()`, `listPresets()`, `validateProfile()`.
- **`x-show-if` keys** in profile.schema.json are full dotted paths, e.g. `{"aws.authMode": "sigv4-wss"}`.
- **Credential helpers:** `lib/connection/credentials/{sas,jwt,sigv4}.js`.
- The connection profile schema is `lib/connection/profile.schema.json`.
- Session and Will handling follows the mqtt.js caveats in plan §7: `reconnectPeriod: 0`, one backoff scheduler, stores kept across reconnects.

### 6. `lib/nf` — the NF adapter (the only module that talks to NF)
```js
const nf = require('./lib/nf').create({http /* sdk.http axios */, log});   // or require('./lib/nf/fake').create()
// points
await nf.points.query(query, {layer}) -> PointView[]          // query = NF structured query JSON
await nf.points.upsert([{uuid, layer, name, parentName, attrs, units, enum, writable, hplDriver}]) 
await nf.points.writeData([{uuid, layer, values: [{ts, value}], errors: [{ts, message}]}])
await nf.points.latest(uuids) -> {uuid: {value, ts, quality, status}}
await nf.points.markStale(uuids, ts)
nf.points.observe({query|uuids|layer}, onUpdate) -> {stop()}  // ObserveDataUpdates stream; onUpdate({uuid, value, ts})
// commands (all writes go through the command service)
await nf.commands.start({name, durationMs|expiresAt}) -> {id, expiresAt}   // adopts existing by name
await nf.commands.write({commandId, writes: [{uuid, layer, value, priority}], cancelOnConflict, cancelOnError}) -> {errors: [{uuid, message}]}
await nf.commands.extend(id, expiresAt); await nf.commands.clear(id, [{uuid, priority}]); await nf.commands.cancel(id)
await nf.commands.get({id|name}) -> Command|null
nf.commands.observe({layer|uuid}, onAction) -> {stop()}       // ObserveRawCommandActions; onAction({type:'WRITE'|'CLEAR_WRITE'|..., commandId, uuid, value, ts})
// app files (UI/agents use the same paths)
await nf.files.read(path) / write(path, content) / list(dir)
```
`lib/nf/fake.js` implements the same interface in memory. It records upserts, data, commands and actions, and can raise update and action events. Every unit test and fixture uses it.

### 7. `lib/behaviors` — the behavior plugin interface
Each file `lib/behaviors/<name>.js` exports:
```js
module.exports = {
  name: 'sequence',
  roles: ['host', 'edge'],
  optionsSchema: { /* JSON Schema for this behavior's options */ },
  create(options, api) { return instance; }
};
```
`api` is passed in by the engine:
```js
{ integration: {id, name, role}, params, protocol /* CompiledProtocol */, log, clock,
  store,                 // persistent KV: await get(key), await set(key, val), await del(key), keys(prefix); backed by local/state/<integration>.json
  nf,                    // NF adapter (§6)
  publish(routeName, {group, points, event, trigger}) ,  // render+publish an outbound route by name
  publishRaw({topic, payload: Buffer|tree, codec, qos, retain}),
  emit(eventName, data), on(eventName, fn),               // integration event bus (triggers `event:<name>` routes)
  setWill({...}), connection /* MqttConnection */, scheduler /* if present */ }
```
Every instance hook is optional and may be async. The engine calls them in the behavior order given in the definition:

| Hook | When | Return |
|---|---|---|
| `start()` / `stop()` | integration start / stop | n/a |
| `onConnect()` / `onDisconnect(reason)` | MQTT session up / down | n/a |
| `willMessage(will)` | before each connect | a modified will, or `undefined` |
| `beforeInbound(route, ctx)` | decoded message, before foreach and mapping | `{drop: true}` to stop processing, or `{vars}` to merge into ctx |
| `afterInbound(route, ctx, result)` | after mapping; `result = {points, writes, events}` | n/a |
| `beforeRender(route, ctx)` | before an outbound route renders | `{vars}` to merge (e.g. `{seq: 5}`), or `{skip: true}` |
| `afterPublish(route, message)` | after a successful publish | n/a |
| `onWrites(writes, ctx)` | inbound writes (edge) or NF driver writes (host) | `{handled: true}` if this behavior performed them |
| `functions()` | at compile time | `{name: fn}`, extra JSONata functions |
| `vars()` | at every render or inbound | static vars, e.g. `{host: {primary_online}}` |
| `status()` | admin status | JSON |
| `onPointUpdate(view)` | exporter: a point's value or metadata changed (edge) | n/a |
| `pinName(view, rendered)` | exporter: external name computed; return the pinned name | string |
| `capture(msg)` | store_and_forward only: a publish failed | n/a |
| `triggers` (property) | scheduler: the triggers it drives | array |

`api` also exposes `integration.writePolicy`, `integration.readOnly`, `config` (the full integration config) and `groups(routeName)` (the exporter's current groups). Host-role writes render through `api.publish('writes', {group, writes, trigger: 'write'})`. More:
- `api.template`: lib/template with `compileValue`/`compileTemplate` pre-bound to the definition's `functions:` macros and the behaviors' `functions()`, so behavior-compiled templates (write-policy expressions, document topics, …) can call macros.
- `api.publishRaw({topic, payload, codec, qos, retain, route, validate})`: `validate` runs the definition's validation rules on a tree payload (a route name = rules whose `routes` list it plus rules without `routes`; `true` = all; an array of names), honoring the integration's `validate: warn|drop|off`. Returns `{published, issues}`.
- `api.markPublished(routeName, points)`: record values as already sent (e.g. by a DBIRTH), so the next COV of that route doesn't repeat them. Forwards to `scheduler.markPublished`.
- Behavior options are rendered before `create()`: option strings whose expressions use only `params`/`integration`/`conn`/`site` become their values (`{{ params.<duration> }}` alone becomes `"<ms>ms"`); strings that use other variables are passed through for the behavior to evaluate.
- A behavior module that contributes to the Will declares `setsWill: true` (session_death, host_state).

Official bus events: `writeback.state`, `writeback.disable`, `writeback.enable`, `writeback.release` (release held writes, kill switch untouched), `document.patch`, `write.ack`, `config.rates`, plus engine events `points:update` and `points:selection` ({added, removed}). Routes may set `fullDocument: true`, which `writeback`'s `relinquish: onAbsent` relies on.

**v1 catalogue** (options documented in `docs/behaviors.md`):

| Owner | Behaviors |
|---|---|
| engine | `scheduler`, `pinned_names`, `writeback`, `outbound_writes`, `store_and_forward` |
| sparkplug | `sequence`, `alias_table`, `birth_certificates`, `session_death`, `host_state` |
| udmi | `document`, `config_apply` |

### 8. `lib/engine` — orchestration
```js
const { Engine } = require('./lib/engine');
const engine = new Engine({nf, log, clock, root: '/app', registry, secrets});
await engine.start();                // loads local/connections, local/integrations; starts enabled ones
await engine.reload();               // re-read files, restart only what changed
engine.status() -> {integrations: [...], connections: [...]}
await engine.preview(integrationId, {device, route, inbound: {topic, payload}}) -> {publishes: [{topic, payload, valid, issues}], points, writes}
await engine.stop()
```
- **One `Integration` object per enabled integration file.** It owns a router (inbound), an exporter (outbound), its behaviors, and a reference to a shared `MqttConnection`. Integrations that use the same connection profile share one client, **except** that one MQTT connection carries one Will: when two or more integrations whose behaviors set a Will (`setsWill`) share a profile, each gets its own `MqttConnection` (client id suffixed `-<integration id>` unless the template contains `integration.id`); this is noted in `status().configErrors` (level `info`).
- **Will timing:** the integration registers `conn.beforeConnect(() => refreshWill())`; MqttConnection awaits every hook before building CONNECT, so the Will (Sparkplug bdSeq) is final before each (re)connect. An integration that sets a Will and joins an already-connected connection reconnects it once.
- **Disconnect kinds:** `disconnect {kind: 'refresh'}` (proactive credential refresh) does not run behaviors' `onDisconnect`; `onConnect` runs again on the new session.
- **Selection refresh:** the exporter re-runs the selection every `reselectIntervalMs` (default 300000) and adds/removes points without a reload.
- **Exporter:** an initial snapshot via `nf.points.query` + `latest`, then `nf.points.observe`. It groups points and feeds the `scheduler`, which calls `publish(route, {group, points, trigger})`.
- **Router:** on each message, match patterns → decode → behaviors `beforeInbound` → foreach → map → upsert/data (host) or writeback (edge) → `afterInbound`.
- **Driver server:** `lib/engine/driver-server.js` is a localhost HTTP server that receives NF command-service driver writes for host-role points (`POST /driver/write`, hplv1 `WriteRequest` → `WriteReply`; `/driver/read` answers the last known value). All host points live on the app layer `mqtt` (app.json) and are routed by their `integration` attribute. It also serves the admin API on `127.0.0.1:${MQTT_BRIDGE_PORT:-47071}`.
- **Test connection** (`lib/engine/test-connection.js`): connects with `clientId + "-test"`; for providers whose client id is fixed by identity (azure-iot-hub, clearblade, aws-iot) it reports the live session (stage `live`) instead of connecting while the engine holds it, otherwise warns. `testTopic` sets the echo topic (default: `<prefix>/nf-mqtt-bridge-test` from the first integration's prefix-like parameter). Template vars: `{site: {id, name}, connection, integration}`; site comes from app options `siteId`/`siteName`, env `NF_SITE_ID`/`NF_SITE_NAME`, balena, else the hostname.

### 9. Hooks
- `hooks/engine.js` (scheduled every minute): creates the singleton `Engine` on first call, and on later calls checks it and restarts it if it died. Returns immediately.
- `hooks/admin.js` (on request): `args.action` is one of `status | validate | check-draft | preview | test-connection | reload | list-protocols | export-protocol | import-protocol | fixtures | docs`. Stateless actions (validate, check-draft, fixtures, export, import, docs, mapping-*, cleanup) run in-process; validate/import pass the behavior registry, so unknown behaviors and bad options are reported. Stateful ones (status, preview, reload, messages, reset-pinned) are proxied to the engine's localhost admin API. `test-connection` goes to the engine first (it knows the live session) and runs in-process when the engine is down. Returns JSON.

## Configuration files (on the NF site, under `/app/local/`, untracked)

### Connection profile: `local/connections/<id>.json`
```json
{ "id": "emqx-prod", "name": "EMQX prod", "provider": "generic",
  "protocolVersion": "5", "transport": "tls", "host": "broker.example.com", "port": 8883,
  "clientId": "nf-{{ site.id }}-{{ integration.id }}", "keepalive": 60, "clean": true,
  "username": "nf", "password": {"secretRef": "emqx-prod/password"},
  "tls": {"ca": {"secretRef": "emqx-prod/ca.pem"}, "minVersion": "TLSv1.2"},
  "publish": {"qos": 1, "retain": false}, "reconnect": {"initialDelayMs": 1000, "maxDelayMs": 120000} }
```
- Provider-specific blocks are `aws`, `azureIotHub`, `eventGrid`, `clearblade` and `emqx`. Full schema: `lib/connection/profile.schema.json`.
- **Secrets** live in `local/secrets/<path>`, one file per secret, and are referenced as `{"secretRef": "<path>"}`. They are never written into exports.

### Integration: `local/integrations/<id>.json`
```json
{ "id": "electracom-hv", "name": "Electracom HV", "enabled": true,
  "protocol": {"id": "udmi-electracom", "version": "^1"}, "role": "edge", "connection": "emqx-prod",
  "params": {"registry_id": "HV"},
  "select": {"layer": "model", "query": {"field": {"property": "equipRef", "exists": true}}},
  "readOnly": false,
  "writePolicy": {"lifetime": "30m", "onLocalOverride": "yield"},
  "mapping": {
    "templates": [{"messageType": "events/pointset", "topic": "{{ $etopic('telemetry') }}"}],
    "assets": [{"device": "ahu-1003001", "match": {"equipRef": "AHU-1003001"}, "site": "hv", "floor": "03", "guid": "ifc://…", "room": "B2-01", "payloadTypes": ["metadata", "state", "events/pointset", "config"]}],
    "pointTemplates": [{"subtype": "AHU", "match": {"class": "supplyAirTemp"}, "name": "supply_air_temperature_sensor", "writable": false}]
  },
  "pinned": {},
  "overrides": {},
  "validate": "warn" }
```
- `readOnly: true` means **no writes into NF and no inbound command routes**: inbound routes of kind `write`, `config` or `command` are neither subscribed nor run (an edge role's explicit `subscribe` list is replaced by its remaining routes' filters). Host data routes are still subscribed and ingested; NF→MQTT driver writes are refused with a driver error.
- Other engine keys:
  - `writeSource`: host only, `driver` (default; NF writes arrive through the app layer's driver URL) or `actions` (follow the command service's raw action stream; direct writes without a command are not seen).
  - `enabledOutbound: false`: refuse every publish (emergency stop).
  - `intervalMs`: interval/heartbeat timer used only when no behavior owns those triggers (no `scheduler`); default `params.interval_ms`, else `params.sample_rate_sec`×1000, else 60000. Without a scheduler the engine also publishes a full snapshot of those routes on every (re)connect, and `cov` routes on change.
  - `reselectIntervalMs`: re-run the point selection this often to pick up new points (default 300000; 0 disables).
  - `validate`: `warn` (default) | `drop` | `off` for validation rules at runtime.
- `mapping` is the Electracom-style relational model. An asset matches a device; a point template matches a point by asset subtype plus a point predicate. The matched rows appear as `p.asset` and `p.map`. `asset.device` replaces the device id; a template's `name` is only `p.map.name` (export.name decides, e.g. `$coalesce(p.map.name, …)`). CSV import/export of `mapping` lives in `lib/mapping` (canonical asset keys follow UDMI naming: `serial_no`, `firmware`, `make`, `model`, `guid`, `room`, `name`, `location_site`; the workbook itself is read as .xlsx by `lib/mapping/xlsx.js`, without a dependency, and each sheet goes to the table its name or headers name). The browser's CSV import and cell editor (`static/js/lib/mapping-csv.mjs`) follow the same header aliases and cell rules; `test/unit/mapping-parity.test.js` checks that both read and write every file alike.
  - **`assets[].payloadTypes`** (`lib/mapping/payload-types.js`): the message types the asset gets, e.g. `["metadata", "state", "events/pointset", "config"]` (a list, or a string separated by `,` `;` `|` or spaces). Names match route names case-insensitively, ignoring a leading `events/`. Outbound routes render nothing for an asset that does not list them (`Exporter.render`, so publish, preview and fixtures agree); an inbound message addressed to its device (`t.device`) on an unlisted route is refused before any behavior runs (`E_PAYLOAD_TYPE`, so a refused config neither writes nor changes rates). Absent, empty, `*` or `all` = every route.
  - **`templates`** (`lib/mapping/templates.js`): one row per message type with `topic`, `payload`, `codec`, `qos`, `retain`. At start each row becomes a route override merged by name (outbound or inbound, found by route name), before the integration's own `overrides`, which therefore win. A payload is JSON or YAML text (or an object) and replaces the route's payload; a single `{{ expression }}` stays an expression. The topic uses the route's own syntax: a `{{ }}` template for outbound routes, a `{name}` pattern for inbound ones; inbound rows take only a topic. An unknown message type or a bad payload fails the start (and `validate`) with `E_MAPPING`.

## Write policy → command service

Every write goes through the command service. The engine's `writeback` implements this mapping:

| Policy | Implementation |
|---|---|
| `context` + `contextName` | `nf.commands.start({name, durationMs})` once per context. A name already in use is adopted with `nf.commands.get({name})`. |
| `priority` | `writes[].priority` (system_priority) |
| `lifetime` | the duration or expiresAt passed to start. With `none`, writeback starts a 24 h command and keeps it alive with extends (the service caps commands at 24 h). The engine's fallback policy (no writeback behavior) uses the same defaults (`lib/behaviors/write-policy-defaults.js`: allow `p.writable`, priority 10, onConflict hold, …). |
| `extendOnWrite` | `nf.commands.extend(id, now + lifetime)` on each write |
| `onConflict: yield` | `cancelOnConflict: true` |
| `onError: cancel` | `cancelOnError: true` |
| `onLocalOverride` | `overrideDetect: command`: `nf.commands.observe({uuid})`, a `WRITE` from another command. `overrideDetect: value`: `nf.points.latest(held uuids)` every `overridePollMs`; an armed point whose value differs from ours for `overrideAfter`. Then `yield` → `clear` ours; `reassert` → rewrite after `reassertAfter`; `hold` → nothing |
| `relinquish` | `nf.commands.clear(id, [{uuid}])` |
| `onDisconnect` | on connection loss: `release` → cancel the context command(s); `release_after:<d>` → timer |
| `dedupe` | the last written value per uuid is kept in `store`; an unchanged value is skipped |
| `confirm` | `command_reply`: the errors in the write reply. `point_error_window`: poll `latest` for errors newer than the write, then check the command's pending writes (backoff = failure, scheduled = still updating). Pending writes are re-checked every `pendingRecheckMs` until delivered. `echo`: wait for a value update equal to the written value. |

## Tests
- **`test/unit/<module>.test.js`:** vitest with fake clock and fake nf, no network.
- **`test/conformance/protocols.test.js`:** loads every file in `protocols/`, validates it, and runs its fixtures.
- **`test/integration/`:** an aedes in-process broker (with contract fakes), plus mosquitto and emqx via testcontainers. Docker-only tests are skipped when Docker is unavailable.
- **`test/e2e/`:** a real NF via docker compose, or a live site (`NF_URL`, `NF_TOKEN`). Opt-in.

## Verified platform facts (spikes on NF 3.10.9-1, 2026-10-08)

- **Single app layer `mqtt`.** It is declared in `app.json` with `structuredComponents` and `driver.url.{write,read,status}` = `http://127.0.0.1:47071/driver/*`. Host-role ingested points live on this layer with `hpl_driver: "mqtt"` and an `integration` attr. Patching the app's own layer at runtime restarts the app's runtimes, so never do it.
- **Driver write request:** `{"writes":[{"point":{…,"hplDriver":"mqtt"},"value":{"normalized":{…}},"options":{}}]}`.
  - Reply `{}`, or `{"errors":[{"uuid","error":{"message"}}]}`. HTTP status is ignored, so always answer 200 with a WriteReply.
  - `/read` must return the true current value: `{"results":[{"uuid","hplValue":{…}}]}`. The command service reads before the first write in a command, then reverts on Clear/Cancel by **writing the saved value back**.
  - A driver write does not update the point's value. The app writes data itself after a successful publish.
  - The driver client times out at 60 s.
- **Streams** (`/api/v1/point/updates/data`, `/api/v2/command/updates/actions`): one JSON array (`[{…},{…}`), not NDJSON.
  - Envoy cuts them at 15 s (504 when idle), so resume with `version=<last>`. `version` is exclusive, and the WAL replays with no gaps.
  - `layer=` does not filter; use `uuids=` or dotted `structuredQuery.*` params.
  - Direct writes without a command id don't appear in the actions stream.
- **Batch data:** `POST /api/v1/points/data` `{layer, points:[{uuid, values:[…]}], isAsync}` (NF ≥ 3.10.5) takes 15 ms for 200 points.
- **Admin hook calls:** `POST /api/v1/apps/{app}/hooks/{hookUuid}` (body = args) returns `{pid}`. Poll `GET …/results?pid=` until `results[0].state == STATE_SUCCESS`; `returnValue` holds the hook's `message` string. Hooks return `{result:"success", message: JSON.stringify(payload)}`.
- **Hooks:** CommonJS hooks only. Module state survives scheduled re-invocations.
- **Uninstall:** deleting the app does not delete its layer. The admin `cleanup` action removes it.

## Admin hook contract (used by the UI and by agents)

**Calling convention:**
- StartHook args are `map<string,string>`. Callers send `{action, …, json: JSON.stringify(allArgs)}`, and the hook reads `args.json` when it is present.
- The hook returns `{result: "success", message: JSON.stringify(payload)}`.

**Actions:**
- `status {messages?, audit?}`
- `test-connection {connection, testTopic?}` → `{ok, stages, warnings?}`; stage `live` when a fixed-client-id provider's live session is reported instead of connecting
- `preview {integration, device?, route?}` or `preview {integration, inbound: {topic, payload|payload_b64}}`
- `validate {content, filename}` or `validate {integration}`
- `check-draft {content}` → `{ok, valid, metadata, errors, warnings, routes, fixtures}`: validate, run every fixture with its output (`actual`) and list routes without a fixture, all with draft line numbers; saves nothing (`lib/engine/draft.js`, the UI's Editor tab)
- `import-protocol {content, filename, force?}`
- `export-protocol {id, version?, flatten?}` → `{yaml}`
- `fixtures {id|path}` → `{results}`
- `list-protocols` → returns roles, parameters, connection and route names per protocol
- `reload`
- `reset-pinned {integration, uuids?}`
- `cleanup {confirm: "mqtt"}`
- `docs`

**Secret refs:** `<connId>/password`, `<connId>/ca.pem`, `<connId>/cert.pem`, `<connId>/key.pem`.

**Connection profile schema** (`lib/connection/profile.schema.json`): the UI form reads the extension keywords `x-advanced`, `x-provider`, `x-secret`, `x-show-if`, `x-order`, `x-enum-labels` and `x-locks`.

**Files API gotchas:**
- There is no ListFiles RPC; listings come from `Application.files`.
- `ReadFile` on a missing file returns HTTP 500 "error reading file", so treat it as not found.
- `WriteFile` takes a base64 JSON string body. The proto binds `body: "data"` to bytes. Not yet live-verified.
