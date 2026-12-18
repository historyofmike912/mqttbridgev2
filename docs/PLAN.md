# Generic MQTT Application for Normal Framework — Plan

Status: implemented in v0.1.0 (2026-10-08); this is the original design plan, kept for reference. See `CHANGELOG.md` for what changed since. · Date: 2026-10-08
Working name: **`nf-mqtt-bridge`** (repo name to be confirmed)

Inputs:
- Customer specs in `mqtt-specs/`: *Electracom MQTT Translation* and *DMCE SDLT Integration Technical Specification V2*.
- NF's existing `src/sparkplug`, `src/sparkplug-consumer` and `src/udmi`.
- The NF application runtime (`src/application`, `js-sdk`).
- Existing apps: rzero, emerson, avuity, alc.
- Current MQTT-provider documentation.

---

## 1. Goals and non-goals

**Goals**
1. One NF application that can **read** (subscribe → create/update NF points) and **write** in both directions:
   - NF point writes → MQTT publishes.
   - MQTT commands → NF writes.
   It can also **export** NF points to MQTT under customer-defined topics and payloads.
2. Behaviour is driven by **protocol definitions**: declarative, versioned files (topic templates, payload templates, codecs, built-in behaviors) that can be **exported and imported**. Bundled definitions live in a committed `protocols/` directory, which includes **Sparkplug B** and **UDMI**.
3. A **connection settings page** with full generic MQTT options and presets for AWS IoT Core, Azure IoT Hub, Azure Event Grid, ClearBlade, HiveMQ Cloud and EMQX Cloud.
4. **`AGENTS.md`** plus a JSON Schema, so an AI agent (through the NF MCP `manage_app` tool) can inspect, author and reconfigure integrations at runtime.
5. A **test harness** in the repo: unit tests, protocol conformance tests, broker integration tests and an NF end-to-end test.
6. Its own GitHub repo with a logo, created with `gh`.

**Non-goals for v1**
- An embedded, internet-facing MQTT broker. DMCE needs one, but v1 points at an external hosted broker; see §11.
- Arbitrary user JavaScript in the message path.
- The REST and Event Hub transports that DMCE also allows. The template engine is written so they can be added later.
- UDMI discovery (`events/discovery`).

---

## 2. What the specs require (research summary)

| Source | Direction | Shape | Hard parts |
|---|---|---|---|
| **Electracom** | NF→broker: `state`, `metadata`, `events/pointset`. broker→NF: `config` | **UDMI 1.5.2** with project variations. Topic is `site/system/floor/device/<type>`. One message per asset; points are a **map keyed by DBO name**. Writes use `value`, not `set_value`. Timestamps use a local offset. | Topic segments come from tags or hierarchy (`~parent/displayName`), with case and padding filters. The same point list feeds two payloads. Config does two jobs: it writes points and also changes `sample_rate_sec`. Broker writes are relinquished after a TTL and give way to local BMS control. Needs a kill switch, an IFC GUID and room per asset, BACnet→DBO units, a **dry-run preview**, and a **3-part CSV import** (templates / assets / point templates by subtype). |
| **DMCE SDLT (Microsoft)** | NF→broker only (**read-only, "diode"**) | JSON with `Datapoint/Tag Name, EventTime, Value, TelemetryType, Quality, IsIntegrity`. The LP may pick one of **4 shapes**: flat array; site envelope; per-device envelope; per-device with per-tag fields. Topic root is `{SITE}/#`. | **Microsoft is the client and connects to *our* broker**: mTLS against the Microsoft CA with a subject check, IP allow-list, SNI, MQTT 3.1.1 only, QoS ≥1, 99.9% uptime. Payload rules: numbers only (alarms 0/1 with polarity), no null or NaN, quality derived from point health, a **heartbeat at least every 60 s** with `IsIntegrity=1`, EventTime equal to the observed time (UTC Z, 3 or 4 fractional digits), tag names sanitized and unique per site, and **names stable across NF renames**. |
| **Sparkplug B 3.0** | both roles | protobuf. `spBv1.0/G/TYPE/N[/D]` | seq (0–255 per node), bdSeq tied to the LWT, alias tables per node, births before data, rebirth requests, STATE primary host, gzip variants. The existing NF services deviate from the spec in several places; the new app is spec-correct and keeps an optional "NF legacy" profile. |
| **UDMI 1.5.2** | both roles | JSON, `/r/{reg}/d/{dev}/…` | Config is a *full desired-state document*. The device side must echo writeback through `value_state` and `state_etag` and honour `set_value_expiry`. Logentries; sample_rate and sample_limit. NF has **no UDMI backend writeback today**, and this app adds it. |

Conclusion: a pure "topic + payload template" system covers DMCE and most of Electracom. Sparkplug needs a codec plus stateful behaviors, and so do UDMI writeback and config. Hence the design is **declarative templates + a small library of named built-in behaviors**.

---

## 3. Platform constraints (NF application runtime)

These come from `src/application/*` and `js-sdk`, and they shape the design:

- **Hooks are Node 22 only.** Each hook runs in its own process, chrooted to `/var/nf/apps/<id>/`, with cwd `/app`. Hooks share the filesystem and npm deps but **not memory**. `npm install` runs at install time.
- **`app.json` is decoded strictly** as the `automationv1.Application` proto. Unknown fields make it fail, and there are no fields for a logo, version or settings schema. The logo is a root file `/logo.svg|png`. The version goes in `package.json`.
- **There is no long-running hook type.** Use the rzero pattern instead: a `MODE_SCHEDULED` hook that runs every minute starts the engine at module scope, returns immediately, and then acts as a watchdog. Expect restarts on config changes, upgrades and crashes, so the engine must resume cleanly.
- **The config form is a flat typed key/value list.** It has no bytes or multiline fields, and `secret` only masks the input. Structured config therefore lives in **files** under an untracked `local/` directory, which survives the `git reset --hard` on upgrade. The custom UI is served from `static/` with `?token=` as a Bearer token.
- **`sdk.http` has a 5 s default timeout.** Override it for streams.
- **Writes from NF to app-owned points:** no existing app does this. The one implemented path is the layer `driver.url{write,read,status}` HTTP driver. The command service POSTs `hplv1.WriteRequest` and expects `WriteReply`. The `hook` driver variant returns Unimplemented. → **Spike S1.**
- **Inbound MQTT writes to NF points** go to `POST /api/v2/command/write`, with a command context carrying priority, duration and name. This is the same pattern as `src/udmi/writeback.go` and `src/sparkplug/dcmd.go`.
- **`auth.apiKey.scopes` must be in `app.json`**, or hooks call NF anonymously and fail on sites with auth enabled.

---

## 4. Architecture

```
                    ┌──────────────────────── NF application (Node 22) ───────────────────────┐
 static/ UI ──REST──▶ NF API ─StartHook─▶ hooks/admin.js ──localhost HTTP──┐                  │
 (connections,       (files, config,                                       ▼                  │
  integrations,       restart)                    ┌──────────── engine (hooks/engine.js) ─────────────┐
  protocols,                                      │ ProtocolRegistry ◀─ protocols/*.yaml + local/…    │
  preview, status)                                │ IntegrationManager (one per local/integrations/*) │
                                                  │   ├─ Connection (mqtt.js + preset + credentials)  │
 NF command svc ──layer driver.url──▶ /driver/write │   ├─ Router: inbound topic match → codec → map  │
                                                  │   ├─ Exporter: point source → group → render     │
 NF point API ◀── ingest (points, data) ──────────│   ├─ Behaviors (seq, alias, birth, document,     │
 NF point updates stream ──▶ PointSource ─────────│   │   config_apply, writeback, scheduler, …)     │
 NF command API ◀── inbound writes (v2 write) ────│   └─ Status/metrics ring buffer                   │
                                                  └────────────────────────────────────────────────────┘
```

**Code layout.** `lib/` holds pure, NF-agnostic modules: template, topic, codecs, protocol loader, connection, behaviors. `lib/nf/` holds thin adapters around `sdk.http`. Hooks are small wrappers. With this split, nearly everything is unit-testable without NF.

### 4.1 Hooks (`hooks-update/*.json`)

| Hook | Mode | Role |
|---|---|---|
| `engine` | SCHEDULED, every 1 min, `noPoints` | Start or watchdog the engine singleton. It hosts the localhost HTTP server for driver writes and the admin API. |
| `admin` | ON_REQUEST, `noPoints` | The UI and agents call it with `args` (`validate`, `preview`, `test-connection`, `status`, `reload`, `import`, `export`). It proxies to the engine's localhost admin API, or runs stateless work such as validate and preview itself. |

**Point source for export.** Prefer streaming `GET /api/v1/point/updates/data` (ObserveDataUpdates) from inside the engine, filtered by each integration's structured query, plus an initial latest-value read. Fall back to an ON_DATA hook only if streaming from a hook proves unreliable (Spike S3).

### 4.2 Data model

- **Protocol definition** (reusable, importable): *how* to talk. Topics, codecs, routes, payload templates, behaviors, parameters, connection constraints, validation rules, and built-in test fixtures.
- **Connection profile** (`local/connections/<id>.json` + `local/secrets/`): *where* to connect. Provider preset plus MQTT options. Secrets are stored apart from the profile and never exported.
- **Integration** (`local/integrations/<id>.json`): *what* to exchange. It holds:
  - the connection ref and protocol ref + version;
  - the role (`host` = ingest remote devices, `edge` = export NF points);
  - parameter values;
  - point selection (an NF structured query);
  - **assets and point-mapping tables**, the Electracom-style relational model;
  - direction switches (read-only / inbound-disabled kill switch);
  - **pinned external names**.
- **Runtime state** (`local/state/`): bdSeq/epoch, alias tables, pinned-name registry, UDMI documents and last config, and an optional store-and-forward queue.

Several integrations can run at once, for example UDMI to Electracom and SDLT to Microsoft.

---

## 5. Protocol definition format

The format is YAML or JSON, validated by `protocols/schema/protocol.schema.json` (JSON Schema 2020-12). Export produces a single self-contained file, `<id>-<version>.nfproto.yaml`.

```yaml
apiVersion: nf.mqtt/v1
kind: ProtocolDefinition
metadata: {id: udmi, name: "UDMI 1.5", version: 1.0.0, description: ..., homepage: ...}
extends: null                     # or another protocol id; deep-merge overrides (Electracom = extends udmi)
parameters: [ {name, type, default, required, roles, pattern, description, advanced} ]
connection:                       # constraints the connection must satisfy (UI enforces)
  protocolVersion: ["3.1.1"]      # e.g. SDLT
  minQos: 1
codecs: {j: {type: json, numbers: native}, spb: {type: sparkplug_b, compression: none}}
roles:
  host: {subscribe, inbound[], writes{outbound, confirm}, behaviors{}}
  edge: {export{select, group, name, collisions, pin}, outbound[], inbound[], behaviors{}}
validation: [ {rule: forbidden_chars, field: Datapoint, chars: " ?=\",\n\r"}, {rule: unique, scope: site, field: Datapoint}, {rule: json_schema, ref: udmi/events_pointset} ]
fixtures:                         # used by the conformance test harness AND the UI "try it"
  - {name: ddata-basic, direction: inbound, topic: ..., payload_b64|payload: ..., expect: {points: [...]}}
  - {name: pointset-render, direction: outbound, context: {...}, expect: {topic: ..., payload: {...}}}
```

### 5.1 Templates

- **Expression language: JSONata.** It is mature in Node (it is what Node-RED uses), sandboxed with no JS access, and compiled once and cached. It natively handles map and array construction, group-by, path extraction and date formatting (`$fromMillis(ts, picture, tz)`). We register a small function library:
  - `$sanitize(s, chars, repl)`, `$pad(n, w)`, `$slug`, `$snake`
  - `$dboUnits(u)`, `$udmiUnits(u)`, `$bacnetUnits(u)`
  - `$uuid5(ns, key)`, `$ts(t, {zone, digits})`, `$bool01(v, polarity)`, `$enumIndex`
  - `$attr(name)`, `$tag(name)`, `$parent(n).name`

  CEL was considered. It is better suited to Go, and JSONata covers both extraction and construction.
- **Payload templates come in two equivalent forms:**
  - *Structured*: JSON/YAML in which strings that are entirely `{{ expr }}` keep their type (numbers stay numbers). Special keys are `$each`, `$eachMap` (`key:` / `value:`), `$omit`, `$delete`, `$if`. This is the friendly form for integrators and for preview.
  - *Expression*: a raw JSONata expression, for advanced cases.

  The structured form compiles down to JSONata.
- **Topic templates:** `{var}` segments with filters (`{floor|pad:2}`, `{device|lower}`), optional segments (`{system?}`), and multi-level `{rest...}`. Inbound patterns compile to MQTT wildcards (`+` / `#`) and return named captures (`t.device`). Captures can be constrained to an enum, as in `{type:NBIRTH|DBIRTH}`.
- **Context available to templates:**
  - `point` (uuid, name, attrs, tags, units, latest value, **observed ts**, **quality** derived from status/errors, writable);
  - `equip` / `parent` hierarchy; `asset` (from the mapping table); `params`; `conn`;
  - `now`; `trigger` (`cov|heartbeat|interval|event|birth`); `partial`;
  - variables contributed by behaviors (`seq.next()`, `alias.of()`, `session.epoch`, `writeback.value_state()`, `config.last_config`).

### 5.2 Built-in behaviors (v1)

| Behavior | Used by | Responsibility |
|---|---|---|
| `scheduler` | all edge | full interval; COV with deadband; **guaranteed max interval / heartbeat**; min interval; group-by (all / site / device / attr / per-point); max points or bytes per message (paging); runtime override from config |
| `pinned_names` | SDLT, Electracom | freeze rendered external names per point uuid and warn on drift |
| `document` | UDMI | full-document topics (state on the device side, config on the backend side), debounced and republished on connect |
| `config_apply` | UDMI device, Electracom | parse config; keep the last good config on error; adopt rates; point selection; `last_config` echo; logentries |
| `writeback` | UDMI, Electracom, Sparkplug DCMD | inbound set-value → the command service, governed by the generic **write policy** (§5.3). Also: a `value_state` state machine plus etag, and an audit log. |
| `outbound_writes` | Sparkplug host, UDMI backend | NF driver write → render a command (DCMD, or a config patch). Confirm with `none`, `echo` (value seen within a timeout) or `ack_field` (`value_state`). |
| `sequence` | Sparkplug | seq with modulus and scope (node), validation and gap events |
| `alias_table` | Sparkplug | learn from births (host) or assign them (edge); per-node scope; persisted |
| `birth_certificates` | Sparkplug | edge: NBIRTH/DBIRTH ordering, paging, rebirth on NCMD, on metadata change or on reconnect. host: request a rebirth on an unknown node, device or alias or on a seq gap, rate-limited |
| `session_death` | Sparkplug | LWT epoch (bdSeq) that matches the birth; host-side validation; mark points stale |
| `host_state` | Sparkplug | publish or follow STATE; bind command-context lifetime to primary-host online status |
| `store_and_forward` | SDLT (optional) | disk-backed QoS 1 queue (`mqtt-level-store` or our own) that replays with the original EventTime |

### 5.3 Write policy (all writes go through the NF command service)

Decision (user, 2026-10-08): **every write goes through the command service.** There are no direct driver or BACnet writes, and NF is not changed.

- **Inbound MQTT → NF points:** `StartCommand` / `Write` / `Extend` / `Clear` / `CancelCommand` on `/api/v2/command/*`.
- **NF writes to app-owned (ingested) points:** these already pass through the command service. It hands them to the layer's `driver.url.write`, which points at the engine (spike S1). If that path fails, the engine follows the command service's own action stream (`ObserveRawCommandActions?layer=…`) and publishes from it. Either way, the command service stays the single source of truth for priority, expiry and reversion.

A `writePolicy` block can be set at protocol, integration, asset or point level, with the most specific level winning. It maps directly onto command-service primitives:

| Option | Values | Maps to |
|---|---|---|
| `priority` | 1–16 or expr | `WriteRequest.system_priority` |
| `context` | `integration` \| `device` \| `point` \| `message`, plus a name template (`mqtt:{integration}:{device}`) | `StartCommand.name`. A name already in use is adopted, not duplicated. |
| `lifetime` | `none` (persistent) \| duration \| expr (e.g. UDMI `set_value_expiry`) | `StartCommand.duration/expires_at` |
| `extendOnWrite` | bool | `ExtendCommand` on each write that refreshes the value |
| `onConflict` | `yield` \| `hold` | `cancel_on_conflict` (yield = drop our command when another command writes the point) |
| `onLocalOverride` | `yield` \| `hold` \| `reassert` | the engine watches `ObserveRawCommandActions` for the point. On a write from another command: yield → `Clear` ours (Electracom: "one relinquishing the other"); hold → keep our value in its priority slot; reassert → write again after `reassertAfter` |
| `onError` | `keep` \| `cancel` | `cancel_on_error` |
| `relinquish` | `onNull` \| `onAbsent` (key missing from a full desired-state doc) \| `never` | `Clear` for that point |
| `onDisconnect` / `onHostOffline` | `keep` \| `release` \| `release_after:<dur>` | `CancelCommand`, or `Clear` after a grace period (Sparkplug STATE, MQTT session loss) |
| `dedupe` | bool | skip unchanged values on retained redelivery or a repeated full config |
| `enabled` / `allow` | kill switch (global, integration, asset); writable allow-list or query | refuse before any command call; reported in the audit log and `value_state` |
| `confirm` | `none` \| `command_reply` \| `point_error_window:<dur>` \| `echo:<dur>` | feeds `value_state` / ack templates |

Outbound (host role) writes use the same block to decide what to publish when the command service relinquishes or expires a write. The options are: publish null or relinquish (`is_null` in Sparkplug, removing `set_value` in UDMI), or publish the reverted value.

### 5.4 Codecs

- `json` (number policy, NaN handling), `text`, `raw`/`base64`.
- `sparkplug_b`: protobufjs with the vendored Tahu `sparkplug_b.proto`, plus gzip, and a protojson variant for the NF legacy format. It decodes to a canonical tree `{timestamp, seq, metrics:[{name, alias, datatype, value, properties{}}]}`, with names resolved from aliases before mapping.
- **Later:** a generic `protobuf` codec driven by a descriptor set.

---

## 6. Bundled `protocols/` directory

| File | Content |
|---|---|
| `schema/protocol.schema.json` | JSON Schema for definitions, which AGENTS.md and the UI both use |
| `sparkplug-b.yaml` | Sparkplug B 3.0, host and edge, spec-correct |
| `sparkplug-b-nf-legacy.yaml` | `extends: sparkplug-b`. proto+gzip, UUID metric names, the NF seq/bdSeq behaviour. For compatibility with sites on the existing NF Sparkplug service. |
| `udmi.yaml` | UDMI 1.5.2, host (backend, with writeback) and edge (gateway). Keeps the existing `src/udmi` UUID namespace, attributes and layer naming so existing points keep their history. |
| `examples/udmi-electracom.yaml` | `extends: udmi`. Topic `{site}/{system}/{floor}/{device}/…`, `value` instead of `set_value`, metadata payload, DBO units, TTL relinquish. |
| `examples/ms-sdlt.yaml` | Microsoft SDLT, with a `shape` parameter (a/b/c/d), numeric coercion, heartbeat ≤60 s, read-only, MQTT 3.1.1, QoS 1 |
| `examples/generic-json.yaml` | One topic per point, `{value, ts, units}`. The simplest starting point for custom formats; also ingests arbitrary JSON telemetry. |

Each file carries fixtures. Upstream UDMI schemas are vendored under `protocols/schema/udmi/1.5.2/` and copied from `gobac/src/udmi/testdata`.

**Import:** a UI upload or an agent `write_file` into `local/protocols/`, then validation (schema, compile every template, run its fixtures) before activation. A definition that fails is stored but disabled, with the errors shown.

**Export:** download any bundled or local definition as a single file, with `extends` optionally flattened. Integration export bundles protocol + integration + mappings without secrets.

---

## 7. Connection layer

**Library:** `mqtt` (MQTT.js) 5.16 for every provider. There are no vendor SDKs; small credential helpers use Node `crypto` (SAS, JWT) and `aws4`/`@smithy/signature-v4` (SigV4).

**Engine behaviour:**
- `reconnectPeriod: 0`, with a single **exponential-backoff + jitter scheduler** shared by the network, auth-failure and proactive-refresh paths.
- Reconnects keep the in/out stores, so QoS 1 is not lost.
- Credential refresh happens in the `reconnect` handler, plus a proactive refresh at about 80% of the TTL.
- An app-level in-flight semaphore and a per-provider payload-size guard.
- `insecureSkipVerify` defaults to **false**. The NF Go services default it to true; we do not copy that.

**Generic options:**
- protocol 3.1.1/5; tcp/tls/ws/wss; host/port/path; failover servers
- client-ID template; clean session/start; session expiry; keepalive; connect timeout
- username/password; MQTT 5 enhanced auth
- TLS: CA, cert/key/passphrase/pfx, SNI, ALPN, minVersion
- LWT
- default publish QoS/retain; MQTT 5 properties; socks/https proxy

**Presets** (each one is defaults + locks with reasons + derived fields + credential source + topic policy):

| Preset | Auth modes | Refresh | Topic policy |
|---|---|---|---|
| generic | none, user/pass, mTLS, JWT | JWT optional | free |
| aws-iot | x509 :8883, x509 :443 ALPN `x-amzn-mqtt-ca`, custom authorizer, SigV4 WSS | SigV4 via `transformWsUrl` | free, validated (≤256 B, ≤7 levels, `$aws/` reserved) |
| azure-iot-hub | SAS (conn string), x509. MQTT 3.1.1, api-version 2021-04-12, wss `/$iothub/websocket` | SAS proactive reconnect | **fixed**: `devices/{id}/messages/events/{propertyBag}`. The logical topic is carried in the property bag. No QoS 2, retain or wildcards. |
| azure-event-grid | x509, Entra JWT, custom JWT (MQTT 5), webhook | JWT reconnect before exp | free, within topic spaces |
| clearblade | JWT RS256/ES256 as password, clientId `projects/…/devices/…` | JWT on every reconnect and before exp | templated `/devices/{id}/…` (the UDMI cloud form) |
| hivemq / emqx | user/pass (TLS 8883 / WSS) | static (EMQX JWT optional) | free |

**Test connection** is a staged diagnostic: DNS → TCP → TLS (verification, ALPN) → CONNACK code → SUBACK → publish echo when the topic policy allows it. Each stage reports pass or fail with the reason. This is the most valuable UX element for cloud setups.

**Secrets** live in `local/secrets/<conn>/` (PEM, keys, passwords) and are referenced as `{secretRef}`. NF has no vault: anyone with automation read scope can read app files. AGENTS.md and the UI say so plainly.

---

## 8. UI (`static/`, no build step)

The UI uses vanilla ES modules, Tailwind CDN, the NF colour tokens and Noto Sans, per `src/mcp/docs/plugin-development.md`. It authenticates with `?token=` → Bearer. It writes config and protocol files through `POST /api/v1/apps/{id}/files/…`, calls `admin` through StartHook, and restarts through `PATCH …/restart`.

Tabs:
1. **Connections:** a provider picker that drives a dynamic form, with locked fields greyed out and their reasons shown. Cert/key upload, credential expiry, and a Test-connection stage list.
2. **Integrations:**
   - Choose a connection, protocol and role; fill in parameters; set the point selection query.
   - **Mapping editor** with assets and point templates by subtype, and CSV/XLSX import and export (Electracom's three-tab model).
   - Direction and kill switches, pinned names.
3. **Protocols:** the library (bundled and local); view with syntax highlighting; import/export; validate; run fixtures.
4. **Preview:** pick an integration and an asset or device. Render every outbound topic and payload from live values without publishing, with validation results such as DMCE rules and UDMI schema checks. Paste an inbound message to see the resulting point updates and writes (Electracom §6).
5. **Status:**
   - Per-connection state, message rates and last errors; a recent-message log; credential expiry.
   - Writeback audit, with value_state per point.

---

## 9. AGENTS.md (agent-configurable)

The file sits at the repo root and is also served by `admin {action:"docs"}`. It covers:
- **Mental model:** protocol / connection / integration. Where each file lives: bundled `protocols/` vs `local/`, which is untracked and survives upgrades.
- **Recipes using the NF MCP tools:**
  - `manage_app read_file /AGENTS.md`
  - `write_file /local/integrations/x.json`
  - `manage_hooks run admin {action:"validate"|"preview"|"test-connection"|"reload"}`
  - `manage_app restart`
  - `manage_hooks logs`
- **Authoring a protocol:** a schema reference, the template language cheat-sheet, the behavior catalogue with parameters, and fixtures-first authoring ("write fixtures from the customer's spec, iterate until `validate` passes").
- **Worked examples:** adapting UDMI for Electracom; configuring SDLT shape (c); ingesting an unknown JSON telemetry feed.
- **Guardrails:**
  - never put secrets in protocol files;
  - read-only integrations must not get inbound routes;
  - preview before enabling;
  - pinned names must not be reset on live SDLT integrations without customer notice.

---

## 10. Test harness

| Layer | Tooling | Covers |
|---|---|---|
| Unit | vitest | template compiler (types, `$each`/`$eachMap`, omit/delete), topic matcher and captures, JSONata function library, codecs (Sparkplug round-trip against Tahu vectors), credential helpers (SAS vs known `az` output and NF's Go `GenerateSharedAccessSignature`; JWT; SigV4 presign), preset lock resolution, behaviors with fake timers (seq wrap, alias scope, bdSeq/LWT match, scheduler heartbeat ≤ max interval, writeback TTL and override) |
| Protocol conformance | vitest + ajv | every file in `protocols/`: schema-valid, all templates compile, **all embedded fixtures pass**. UDMI outputs validate against the vendored 1.5.2 schemas. SDLT outputs pass the DMCE rule set. This runs automatically for imported protocols too, through `admin validate`. |
| Broker integration | aedes in-process (3.1.1) + `eclipse-mosquitto:2` and `emqx` via testcontainers (MQTT 5, mTLS, ws) | end-to-end pub/sub per protocol; **contract fakes** in aedes auth hooks (IoT Hub: SAS validation, topic restriction, QoS 2 rejection, expiry kick; ClearBlade: JWT verification); reconnect preserving QoS 1; TLS negatives (expired, wrong CA, hostname mismatch) generated at setup |
| Simulators | `test/sim/` | Sparkplug edge node and host, UDMI device and backend, SDLT consumer (subscribes `{site}/#` and checks rules). They are also usable by hand against a live site. |
| NF end-to-end | `test/e2e/` docker-compose (nf + redis + mosquitto + sims) | install the app by git URL, configure through the files API, verify point creation from Sparkplug/UDMI sims, export to MQTT, NF write → DCMD/config, MQTT config → NF command with TTL relinquish |
| Live cloud smoke | manual or nightly, gated on secrets | AWS IoT, IoT Hub (short SAS TTL to force a refresh), Event Grid, HiveMQ, EMQX |

CI is GitHub Actions: unit + conformance + aedes on every push, and docker-based integration as a separate job.
A CLI, `npx nf-mqtt-bridge render|validate|decode`, runs the engine offline against fixtures. It is useful for agents and for support.

---

## 11. Risks and spikes (do these first)

| ID | Question | Fallback |
|---|---|---|
| **S1** | Does a layer `driver.url.write` → localhost HTTP server inside the engine hook receive NF writes (command service → app process), including on the monolithic and split deployments? How is writability shown? | Tail `GET /api/v2/command/updates/actions?layer=…` from the engine (still command-service-driven; no NF changes) |
| **S2** | Can the UI get results synchronously from `StartHook` on the `admin` hook, and can `admin` reach the engine's localhost port? | The engine writes `local/state/status.json`, which the UI polls through ReadFile |
| **S3** | Is a long-lived `ObserveDataUpdates` stream stable from a hook, given timeouts and process recycling? | ON_DATA hook (≤1/s) writing to the engine over localhost |
| **S4** | Do npm deps (`mqtt`, `jsonata`, `protobufjs`, `ajv`, `xlsx`) install and run in the app chroot, including on offline sites? | Vendor `node_modules` or bundle with esbuild into `dist/` and commit it |
| **S5** | Ingest throughput: `POST /api/v1/point/data` takes one point per request. Is it fast enough for Sparkplug/UDMI host-role volumes? | Batch through hpl v2 if available; otherwise rate-limit and coalesce |

DMCE broker hosting is out of scope for v1. The app publishes to an external broker that the customer or Normal operates (EMQX, HiveMQ or Event Grid), which provides the mTLS, CA/subject verification and allow-list that Microsoft requires. The plan documents a reference broker configuration (mosquitto/EMQX ACL + `require_certificate`) in `docs/ms-sdlt-broker.md`.

---

## 12. Repo layout

```
nf-mqtt-bridge/
├── app.json                 # strict Application proto: name, description, runtime, minNfVersion, auth scopes,
│                            #   layer {name: "mqtt", structuredComponents, driver.url}, minimal options (enabled, logLevel)
├── package.json             # mqtt, jsonata, protobufjs, ajv, yaml, xlsx/papaparse, aws4; dev: vitest, aedes, testcontainers
├── logo.svg                 # hand-made SVG mark (broker hub + topic tree), NF purple palette
├── README.md  AGENTS.md  LICENSE  CHANGELOG.md
├── hooks-update/{engine,admin}.json
├── hooks/{engine,admin}.js
├── lib/
│   ├── template/  topic/  codecs/{json,text,sparkplug_b}/  protocol/{loader,schema,extends,validate}/
│   ├── connection/{client,backoff,presets/*,credentials/{sas,jwt,sigv4}}/
│   ├── behaviors/*  engine/{integration,router,exporter,status}/  mapping/{csv,xlsx}/
│   └── nf/{points,data,commands,stream,driver-server}.js
├── protocols/{sparkplug-b,sparkplug-b-nf-legacy,udmi}.yaml  protocols/examples/*.yaml  protocols/schema/**
├── static/{index.html, app.js, pages/*, components/*}
├── bin/nf-mqtt-bridge.js    # CLI: render | validate | decode
├── test/{unit,conformance,integration,e2e,sim,certs}/
├── docs/{protocol-format.md, templates.md, behaviors.md, providers.md, ms-sdlt-broker.md}
├── local/.gitkeep           # user state (gitignored contents)
└── .github/workflows/ci.yml
```

---

## 13. Execution plan

| Phase | Work | Parallelizable |
|---|---|---|
| **0. Spikes** | S1–S5 against a dev NF (local or Meridian) with a throwaway app | S1+S3 together; S2; S4+S5 |
| **1. Core lib** (no NF) | Protocol schema + loader + `extends`; template compiler + JSONata function library; topic matcher; json/sparkplug codecs; unit tests | 3 agents: template/topic · codecs · schema/loader |
| **2. Connection** | mqtt.js wrapper, backoff, presets, credential helpers, test-connection diagnostics; aedes contract fakes | 1–2 agents |
| **3. Engine + NF adapters** | IntegrationManager, router, exporter, scheduler, pinned names, NF adapters (points, data, commands, stream, driver server), status | 1 agent (owns the interfaces) |
| **4. Behaviors + protocols** | Sparkplug set (sequence, alias, birth, death, host_state); UDMI set (document, config_apply, writeback, outbound_writes); protocol files + fixtures; conformance suite | 2 agents: Sparkplug · UDMI/SDLT/Electracom |
| **5. UI** | Connections, Integrations + mapping import, Protocols, Preview, Status | 1–2 agents |
| **6. Docs** | AGENTS.md, README, docs/*, logo | 1 agent |
| **7. Harness** | sims, docker e2e, CI workflow | 1 agent |
| **8. Ship** | `gh repo create`, push, install on a test site, live smoke test | me, with user confirmation |

Interfaces are frozen at the end of phase 1: the protocol schema, the behavior plugin interface and the engine context. Phases 2, 4, 5 and 6 can then run in parallel.

---

## 14. Open questions

**Decided (2026-10-08):**
- Repo `normalframework/nf-mqtt-bridge`, private.
- v1 = everything in this plan.
- All writes go through the command service, with a generic write policy (§5.3). No NF Go changes.
- Spikes and live testing on **Meridian** (Demo tenant).

**For the customers**
- **Electracom:** the MQTT Mapping CSV; broker, auth, TLS and QoS details; whether config is retained; whether they want per-point `value_state`.
- **DMCE:**
  - Which of the four payload shapes; topic layout under `{SITE}/`; whether messages should be retained.
  - EventTime precision (3 vs 4 digits).
  - The meaning of Quality and IsIntegrity (the examples contradict the table).
  - Max message size; null/NaN policy; units; alarm polarity for multistate points.
  - Whether a hosted or Event Grid broker is acceptable; the client-cert subject to check and the role of SNI; the rename policy after RFS.
