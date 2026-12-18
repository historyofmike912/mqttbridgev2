<p align="center"><img src="logo.svg" alt="MQTT Bridge" width="120"></p>

# MQTT Bridge for Normal Framework

`nf-mqtt-bridge` is a Normal Framework (NF) application that connects NF to MQTT in both directions. **Protocol definitions** drive it: declarative, versioned YAML files with topic and payload templates, codecs and built-in stateful behaviors. Sparkplug B, UDMI and customer formats are configurations, not code.

- **Ingest** (`host` role): subscribe to remote devices, and create and update NF points with values, units and metadata.
- **Export** (`edge` role): publish selected NF points under customer-defined topics and payloads.
- **Write in both directions**, always through the NF command service:
  - MQTT commands become NF writes, with priority, lifetime, relinquish and override handling.
  - NF writes to ingested points become MQTT commands.

## Features

- **Bundled protocols:**
  - `sparkplug-b` (Sparkplug B 3.0, host and edge, spec-correct);
  - `sparkplug-b-nf-legacy` (wire-compatible with NF's built-in Sparkplug service);
  - `udmi` (UDMI 1.5.2 gateway and backend, with config, state, writeback and logentries).
- **Examples you can import and adapt:**
  - `udmi-electracom` (a customer UDMI variant);
  - `ms-sdlt` (Microsoft DMCE SDLT, payload shapes a–d);
  - `generic-json` (one topic per point; ingests arbitrary JSON);
  - `minimal`.
- **Template library** (ready-made protocols): `smart-building`, `energy-meter`, `hvac` (with setpoint commands), `lighting-control` (with commands), `industrial-equipment`, `environmental-sensor`. See `protocols/README.md`.
- **Template language:**
  - JSONata expressions in `{{ }}`;
  - structured payload directives (`$each`, `$eachMap`, `$if`, `$merge`, `$omit`, `$delete`);
  - a function library for timestamps, units (UDMI/DBO/symbol/BACnet), sanitising, UUIDs and booleans, device properties reported by the device (`$deviceInfo`), and Niagara-style relative paths (`$relPath(p, '~parent/displayName')`).
- **Behaviors:** a scheduler (interval, COV with deadband, heartbeat, rate limit), pinned external names, writeback with a full write policy, outbound writes with confirmation, store-and-forward, the Sparkplug state machine (seq, aliases, births, bdSeq/death, STATE), and UDMI documents and config.
- **Connections:**
  - generic MQTT 3.1.1/5 over TCP, TLS, WS and WSS;
  - presets for AWS IoT Core, Azure IoT Hub, Azure Event Grid, ClearBlade, HiveMQ Cloud and EMQX Cloud;
  - credentials that refresh themselves (SAS, JWT, SigV4, Entra);
  - a staged connection test (DNS → TCP → TLS → CONNACK → SUBACK → echo) with readable reasons.
- **Mapping:**
  - NF structured queries choose the points to export;
  - message templates, asset and point-template tables (Electracom's three-tab model) with CSV import and export;
  - per-asset payload types (which of metadata, state, pointset and config each asset gets);
  - name pinning that keeps external names stable across NF renames.
- **Safety:** preview before you publish, validation rules on every rendered payload (JSON Schema, forbidden characters, uniqueness, numeric, timestamps, size), read-only integrations (no writes into NF; a host keeps ingesting), and kill switches.
- **Agent-ready:** `AGENTS.md` describes how an AI agent configures the app on a live site through the NF MCP tools (`manage_app`, `manage_hooks`).
- **UI:** Connections, Integrations (with the mapping editor), Protocols (library, import/export, fixtures), Editor (write protocol YAML and see errors, fixture results and output as you type), Preview and Status.

## Screenshots

Taken from the UI's dev mock (`static/dev.html`), so the data is sample data.

| | |
|---|---|
| ![Integrations: the mapping editor](docs/images/ui-integrations.png) Integrations: message templates, assets and point templates | ![Editor](docs/images/ui-editor.png) Editor: YAML with live errors, fixtures and output |
| ![Preview](docs/images/ui-preview.png) Preview: render every outbound message from live values without publishing | ![Protocols](docs/images/ui-protocols.png) Protocols: the library, import and export, fixtures |
| ![Status](docs/images/ui-status.png) Status: connections, integrations and the message log | |

## Install on NF

Requirements: NF **3.10.9** or later (`minNfVersion` in `app.json`).

1. In the NF console, open **Applications → Create application → from git URL** and enter this repository's URL.
   - This repo is **private**, so also give a git token with read access (the "git auth token" field, `gitAuthToken` in `POST /api/v1/apps`).
   - The MCP `manage_app create` action has no token field, so use the console or the REST API for private repos.
2. NF clones the repo, runs `npm install` and creates two hooks:
   - `engine`, scheduled every minute. It starts and supervises the long-running engine.
   - `admin`, on request. The UI and agents call it.
3. Open the app's UI (**Applications → MQTT Bridge → Open**), or configure it through an agent (see `AGENTS.md`).

**The app layer and port 47071.** `app.json` declares one layer, **`mqtt`**. Every point ingested by a host integration lives on it, with `hplDriver: "mqtt"`. The layer's driver URL is `http://127.0.0.1:47071/driver/{write,read,status}`. That is how NF writes to ingested points reach the engine, which listens on `127.0.0.1:47071`.
- The `adminPort` app option must stay equal to the port in `app.json`. Change both together, or neither.
- Never patch the app's layer at runtime: that drops the driver URL and restarts the app's runtimes.

**Upgrades.** Use "upgrade" in the console (or `PUT /api/v1/apps/{id}/upgrade`). Configuration lives in the untracked `local/` directory and survives upgrades. If `package.json` dependencies changed, run *Install dependencies* (`manage_app install_deps`) and restart.

## Quick start

Each quick start needs a connection profile. Create it in the UI (Connections), or write `local/connections/<id>.json` (`docs/providers.md`). Then add an integration, **preview** it, enable it and **reload**. The exact agent steps are in `AGENTS.md` §3.

| Protocol | Role | Minimal integration | Notes |
|---|---|---|---|
| `sparkplug-b` | host | `{"protocol": {"id": "sparkplug-b"}, "role": "host", "params": {"group_id": "", "writable": false}}` | Ingests every edge node on the broker. Leave `host_id` empty unless NF is the primary host. |
| `sparkplug-b` | edge | `{"role": "edge", "params": {"group_id": "NF", "node_id": "site-a"}, "select": {"layer": "model", "query": {"field": {"property": "equipRef", "exists": true}}}}` | Each device group becomes a Sparkplug device. DCMD writes go through the command service. |
| `sparkplug-b-nf-legacy` | host / edge | as above | For peers that use NF's built-in Sparkplug service (gzip protobuf, uuid metric names). |
| `udmi` | edge | `{"role": "edge", "params": {"registry_id": "ZZ-SITE", "writeback_enabled": false}}` | Equipment (`equipRef`) becomes UDMI devices: pointset, state, config, writeback (opt-in). |
| `udmi` | host | `{"role": "host", "params": {"ingest_registry": "ZZ-SITE"}}` | UDMI backend: devices become points. NF writes become config `set_value`. |
| `udmi-electracom`\* | edge | `AGENTS.md` §6.1 | Electracom topics, `value` writes, local timestamps, metadata. |
| `ms-sdlt`\* | edge | `AGENTS.md` §6.2 | Read-only SDLT telemetry, shapes a–d, heartbeat ≤ 60 s. |
| `generic-json`\* | host / edge | `AGENTS.md` §6.3 | Any JSON feed, by topic pattern and JSONata paths. |

\* Examples under `protocols/examples/` are part of the library (`source: example`): they appear in the UI and `list-protocols` and can be used by id. Import a copy only to change one.

## Development

```sh
npm install
npm test                    # unit + protocol conformance
npm run validate            # validate every protocol definition
npm run fixtures            # run the fixtures of every protocol, examples included
npm run test:integration    # in-process aedes broker + Mosquitto via testcontainers (Docker optional)
npm run test:e2e            # offline checks; the live NF test skips unless NF_URL is set
npm run test:e2e:live       # against a real NF: see test/e2e/README.md
npm run check:syntax        # node --check on lib/, hooks/, bin/
```

Node ≥ 20. NF runs Node 22. Tests are ESM files that load the CommonJS modules. There is no build step: NF runs the checkout as-is.

### CLI

```sh
npx nf-mqtt-bridge validate protocols                        # or files; non-zero exit on failure (--json)
npx nf-mqtt-bridge fixtures udmi protocols/examples/ms-sdlt.yaml   # ids, files or directories (--json)
npx nf-mqtt-bridge export udmi --flatten                     # print a definition (--version <range>)
npx nf-mqtt-bridge export protocols/examples/udmi-electracom.yaml --flatten
npx nf-mqtt-bridge decode --codec sparkplug_b --gzip payload.bin   # or - (stdin), --hex, --base64
npx nf-mqtt-bridge render protocols/examples/minimal.yaml --route values --context ctx.json --params '{"prefix":"x"}'
npx nf-mqtt-bridge render protocols/examples/minimal.yaml --role host --inbound msg.json   # {topic, payload|payload_b64}
```

The `render --context` file has the same shape as a fixture's `context`: `{group, points, now, trigger, event, partial}`.

The UI can be developed without NF: open `static/dev.html`, which uses the mock API in `static/dev/mock-api.mjs`.

## Repository layout

```
app.json                 NF Application (strict proto): layer "mqtt" + driver URL, auth scopes, options
hooks-update/            hook definitions (engine: scheduled; admin: on request)
hooks/                   engine.js (starts/supervises the engine), admin.js (admin actions)
lib/
  template/              {{ JSONata }} templates, directives, function library, units tables
  topic/                 topic patterns → captures and MQTT filters
  codecs/                json, text, raw, sparkplug_b (vendored Tahu proto)
  protocol/              registry, schema validation, extends/merge, compile, validation rules
  connection/            MQTT client, backoff, provider presets, credentials, test-connection
  nf/                    the NF adapter (points, data, commands, streams, files) + in-memory fake
  engine/                engine, integrations, router, exporter, driver/admin server, fixtures, CLI
  behaviors/             scheduler, pinned_names, writeback, outbound_writes, store_and_forward,
                         sequence, alias_table, birth_certificates, session_death, host_state,
                         document, config_apply
  mapping/               asset/point-template join, CSV import/export
protocols/               bundled definitions, examples/, schema/ (JSON Schema, UDMI 1.5.2 schemas)
static/                  the UI (vanilla ES modules, no build)
bin/nf-mqtt-bridge.js    CLI
docs/                    PLAN, protocol-format, internals, behaviors, templates, providers, ms-sdlt-broker
test/                    unit/, conformance/, integration/, e2e/, sim/, certs/
local/                   site configuration (untracked; created on the site)
AGENTS.md                guide for AI agents configuring the app through MCP
```

## Test harness

| Layer | Where | What |
|---|---|---|
| Unit | `test/unit` | Templates, topics, codecs (Sparkplug vectors), credentials, presets, the engine and behaviors with fake timers and the NF fake, the UI's pure modules |
| Conformance | `test/conformance/protocols.test.js` | Every `protocols/**` definition validates and passes its fixtures. Every route of a bundled protocol must be covered by a fixture (examples only warn). |
| Integration | `test/integration` | The real `MqttConnection` against an in-process aedes broker, with IoT Hub and ClearBlade contract fakes, TLS/mTLS negatives (`test/certs/gen.js`, needs openssl), reconnects, and Mosquitto 2 via testcontainers when Docker is available. `engine-broker.test.js` runs the whole engine (local/ config files, the NF fake, a real broker): export, ingest, both write paths and a broker restart. |
| End-to-end | `test/e2e` | `live.test.js` against a real NF (`NF_URL`): install, configure through the files API, admin actions through StartHook, then check points and publishes. `docker-compose.yml` provides Mosquitto and, optionally, an NF. See `test/e2e/README.md`. |
| Simulators | `test/sim` | Sparkplug, UDMI and SDLT peers, for tests and for manual use against a site |

CI (`.github/workflows/ci.yml`) runs unit, conformance, validation and fixtures on every push, and the broker integration suite (with Docker) as a separate job.

## Limitations (v1)

- **No embedded broker.** The app is always an MQTT client. Microsoft SDLT expects the lease provider to host a broker; see `docs/ms-sdlt-broker.md` for a reference Mosquitto/EMQX setup.
- No REST or Event Hub transports, no UDMI discovery, no arbitrary user JavaScript in the message path. JSONata is the escape hatch.
- **New points are picked up periodically.** The exporter re-runs its point selection every `reselectIntervalMs` (default 5 min); `reload` picks new points up at once.
- **Overrides made outside NF are seen through the value only.** With `overrideDetect: [command, value]` (on in `udmi-electracom`), a broker write yields when the point's value stays different from ours for `overrideAfter` (60 s). A BMS write at a lower priority than ours does not change the value, so it is not seen; detection also waits for NF's own polling of the point.
- Azure IoT Hub and ClearBlade allow no retained messages and fixed topic forms, so Sparkplug and the UDMI host role do not work on them.
- There is no secret vault in NF. Files under `local/secrets/` are readable by anyone with app read scope.
- The MQTT Mapping workbook imports directly as .xlsx (UI: **Import mapping files**; admin `mapping-import {xlsx}`). Number formats are not applied, so a date cell reads as its serial number; formulas import as the value Excel saved (a workbook from another tool may need opening and saving in Excel first, and the import says so). Encrypted workbooks and the old .xls format are not read: save as .xlsx without a password.

## Uninstall

Deleting the app does **not** delete its `mqtt` layer, so ingested points remain. Before deleting:

1. Disable the integrations, so that held writes are released.
2. Run the admin action `cleanup {"confirm": "mqtt"}`. The UI has no button for it: use an agent (`AGENTS.md` §3.11) or StartHook on the `admin` hook. It deletes the layer and keeps the point data. If the app is already gone, `DELETE /api/v1/point/layers/mqtt` does the same.
3. Delete the app. This also deletes `local/`: configuration, state and secrets.

## Documentation

The docs site is built from `docs/` with MkDocs (`mkdocs.yml`); start with `docs/index.md`, **Writing MQTT protocols**: the recommended agent-based flow and the Editor tab. GitHub Actions builds it on every change (`.github/workflows/docs.yml`; the site is the run's `docs-site` artifact). To preview it locally: `pip install -r docs/requirements.txt`, then `mkdocs serve` and open http://127.0.0.1:8000.

- `protocols/AGENTS.md`: the guide for writing protocol YAML (for agents and people).
- `AGENTS.md`: configuring the app through the NF MCP tools; recipes, guardrails, troubleshooting.
- `docs/protocol-format.md`: the protocol definition format (normative).
- `docs/templates.md`: the template language, with examples.
- `docs/behaviors.md`: behavior options.
- `docs/providers.md`: per-provider setup (AWS, Azure, ClearBlade, HiveMQ, EMQX).
- `docs/internals.md`: module contracts, config files, the admin hook contract, verified platform facts.
- `protocols/README.md`: what is bundled, and how to add a protocol.
- `CHANGELOG.md`, `LICENSE`.
