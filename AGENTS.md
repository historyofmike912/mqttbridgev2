# AGENTS.md — configuring MQTT Bridge on a Normal Framework site

This file is for AI agents that configure **MQTT Bridge** (`nf-mqtt-bridge`) on a live NF site through the NF MCP server. It is also served by the app itself: `admin {action: "docs"}` returns this text.

**Writing or changing a protocol definition (the YAML)?** Read [`protocols/AGENTS.md`](protocols/AGENTS.md) first: the workflow from a customer spec, a complete example, recipes, fixture rules and pitfalls. §5 below is the short version.

Everything below was checked against the code. When this file and the code disagree, the code wins. The normative specs are `docs/protocol-format.md` (protocol files), `docs/internals.md` (config files and the admin contract), `docs/behaviors.md` (behavior options) and `docs/templates.md` (template language).

---

## 1. Mental model

There are three kinds of objects. Keep them apart.

| Object | Answers | Lives in | Who writes it |
|---|---|---|---|
| **Protocol definition** | *How* to talk: topics, codecs, payload templates, behaviors, parameters, validation rules, fixtures | `protocols/*.yaml` (bundled) and `protocols/examples/*.yaml` (examples), both read-only, and `local/protocols/*.yaml` (imported) | Normal (bundled), or you via `import-protocol` |
| **Connection profile** | *Where* to connect: broker, provider preset, TLS, credentials | `local/connections/<id>.json` plus `local/secrets/<path>` | You |
| **Integration** | *What* to exchange: one role of one protocol over one connection, with parameter values, the NF point selection, mappings and the write policy | `local/integrations/<id>.json` | You |

**Roles.** An integration picks exactly one role of its protocol:

- **`host`** ingests. It subscribes to remote devices and creates and updates NF points. All of them live on the app's single layer, **`mqtt`**, with `hplDriver: "mqtt"` and an `integration` attribute that names the owner. NF writes to those points reach the app through the layer driver and are published as commands (for example DCMD or a UDMI config).
- **`edge`** exports. It publishes the NF points that its selection query returns. Inbound commands become NF writes through the **command service**.

Several integrations can run at once. Integrations that name the same connection profile share one MQTT client.

**Where files live.**

- `protocols/` is part of the git checkout. An app upgrade (`git reset --hard`) overwrites it. Never edit it.
- `protocols/examples/*.yaml` (`generic-json`, `ms-sdlt`, `udmi-electracom`, `minimal` and the templates) are part of the library with `source: "example"`: integrations can use them by id. Import a copy (with its own id) only to change one (§3.8).
- `local/` is untracked, so it **survives upgrades**. It holds all site configuration:
  - `local/connections/` and `local/integrations/`;
  - `local/protocols/`, the imported protocols;
  - `local/secrets/`;
  - `local/state/`, the runtime state: pinned names, alias tables, UDMI documents and so on. **Do not edit `local/state/`.**

**Secrets.** Put credentials in `local/secrets/<path>`, one file per secret, and reference them from a profile as `{"secretRef": "<path>"}`. String secrets are read as UTF-8 and trimmed, so a trailing newline is harmless. PEM files are read as raw bytes.

> **NF has no vault.** Anyone with automation (app) read scope can read every app file, `local/secrets/` included, through the files API or `manage_app read_file`. Tell the user this whenever you store a credential. Prefer credentials that are scoped to this one site and can be rotated. Exports (`export-protocol`) never include secrets. Never put a secret in a protocol file or an integration file.

**Runtime.** Two hooks run the app:

- `engine` is scheduled every minute. Its first run starts a long-lived engine. Later runs are a watchdog that restarts the engine if it has died.
- `admin` runs on request. It is how you talk to the app.

The engine listens on `127.0.0.1:47071`. There it serves the layer driver (`/driver/write|read|status`) and the admin API that the `admin` hook proxies to. The port is set in `app.json` (`layer.driver.url`) and by the app option `adminPort`, and the two must match.

**Config files are not watched.** After writing files, run `admin reload` (§3.6). Reload restarts only what changed.

---

## 2. Calling the app through MCP

### 2.1 Find the app and its hooks

The app id differs per site (it is chosen at install time). Find it, then the hook UUIDs:

```json
{"tool": "manage_app", "args": {"action": "list"}}
```
Look for `"name": "MQTT Bridge"`. Note its `id` (below: `APP`) and its `hooks`: the one named `admin` (below: `ADMIN_HOOK`) and the one named `engine` (below: `ENGINE_HOOK`). `manage_hooks {"action": "list", "application_id": "APP"}` shows the same ids. Hook ids are UUIDs and they change when the app is reinstalled, so re-resolve them if a call answers 404.

### 2.2 The admin hook calling convention

Hook args are `map<string,string>`. Send the action, and put **all** arguments as one JSON string in `json`:

```json
{"tool": "manage_hooks", "args": {
  "action": "run", "application_id": "APP", "hook_id": "ADMIN_HOOK", "timeout_seconds": 60,
  "args": {"action": "status", "json": "{\"messages\": 20, \"audit\": 20}"}
}}
```

- `manage_hooks run` starts the hook (StartHook), polls its runs until they finish, and returns `{state, results: [{group, state, returnValue}], logs}`.
- **The answer is `results[0].returnValue`**, a JSON string. Parse it.
- On failure the run state is not `STATE_SUCCESS`, and the error message is the JSON `{"error": "<reason>"}`.
- A flat form also works for simple values, for example `{"action": "validate", "integration": "sdlt"}`: values that look like JSON are decoded. Prefer `json`, because it is unambiguous.
- Use `timeout_seconds: 60`. The hook's own limit is 60 s. `test-connection` and `preview` can take 10–20 s.
- Keep the `messages`/`audit` counts of `status` small (10–50). The output grows quickly.

The REST equivalent, used by the UI and by `test/e2e/live.test.js`:
1. `POST /api/v1/apps/{APP}/hooks/{ADMIN_HOOK}` with the args map as the body. It returns `{pid}`.
2. Poll `GET /api/v1/apps/{APP}/hooks/{ADMIN_HOOK}/results?pid=…` until `results[0].state` is final. `returnValue` holds the answer.

### 2.3 Admin actions (exact names)

| Action | Args (inside `json`) | Returns | Runs |
|---|---|---|---|
| `status` | `messages?` (n), `audit?` (n) | `{engine, integrations[], connections[], configErrors[], messages[], audit[]}` | engine |
| `messages` | `integration?`, `limit?` | `{messages: [{ts, dir, topic, bytes, integration, route, status, error?}]}` | engine |
| `reload` | — | `{started[], stopped[], restarted[], unchanged[], failed: [{id, error}], configErrors[]}` | engine |
| `preview` | `integration`, then `device?` / `group?` / `route?` for outbound, or `inbound: {topic, payload \| payload_b64}` | `{publishes: [{route, topic, payload, valid, issues}], points[], writes[], errors[], matched?, offline?}` | engine |
| `reset-pinned` | `integration`, `uuids?` | `{ok, integration, reset}` | engine |
| `validate` | `content`, `filename` (a protocol) **or** `integration` (an id) | `{valid, errors: [{path, message, line?}], warnings?}` | hook |
| `check-draft` | `content` (a protocol, YAML or JSON) | `{ok, valid, metadata, errors: [{path, message, line}], warnings: [{path, message, line, code?}], routes[], fixtures: [{name, ok, diff[], errors[], actual, line?, inherited?}]}`. Saves nothing. Warnings: routes without a fixture, and an id/version that already exists (`W_REPLACES_LOCAL`, `W_SHADOWS_LIBRARY`) | hook |
| `fixtures` | `id` (+ `version?`) **or** `path` (app-relative file), `only?` ("a,b") | `{results: [{name, ok, diff[], errors[], role, route}]}` | hook |
| `list-protocols` | — | `[{id, name, version, source, path, valid, errors, roles, parameters, connection, routes, behaviors}]` | hook |
| `export-protocol` | `id`, `version?`, `flatten?` | `{yaml}` | hook |
| `import-protocol` | `content`, `filename`, `force?` | `{ok, id, version, path, valid, errors}` | hook |
| `test-connection` | `connection` (id) **or** `profile` (object), `timeoutMs?` (≤ 50000) | `{ok, error?, stages: [{stage, ok, ms, detail}], warnings?}` | hook |
| `mapping-import` | `templates?`, `assets?`, `point_templates?` (CSV text), `workbook` (JSON), or `xlsx` (the MQTT Mapping workbook, base64) | `{mapping, warnings}`; with `xlsx` also `sheets: [{sheet, kind, headerRow, rows, warnings}]` | hook |
| `mapping-export` | `mapping`, `format?` (`workbook`) | `{"templates.csv", "assets.csv", "point_templates.csv"}` (CSV text), or a workbook JSON | hook |
| `docs` | `name?` (`AGENTS`, or a file in `docs/`) | `{name, path, text}` | hook |
| `cleanup` | `confirm: "mqtt"` | `{ok, deleted: "mqtt"}` | hook |

The "engine" actions need the engine to be running. If it is not, they fail with `engine is not running (nothing listening on 127.0.0.1:47071); it starts within a minute of install or restart`.

### 2.4 Files

| Need | Call |
|---|---|
| Read a file | `manage_app {"action": "read_file", "application_id": "APP", "path": "/local/integrations/sdlt.json"}` |
| Write a file | `manage_app {"action": "write_file", "application_id": "APP", "path": "/local/integrations/sdlt.json", "content": "<text>"}` |
| Delete a file | `manage_app {"action": "delete_file", "application_id": "APP", "path": "/local/integrations/old.json"}` |
| List files | `manage_app {"action": "list"}`, then that app's `files[]`. There is no directory listing call. |
| Restart the app | `manage_app {"action": "restart", "application_id": "APP"}`. You rarely need this: prefer `admin reload`. |
| After a git upgrade that changes dependencies | `manage_app {"action": "install_deps", …}`, then `restart` |
| App options (`enabled`, `logLevel`, `adminPort`) | `manage_app {"action": "update_settings", "application_id": "APP", "configuration": {"logLevel": "debug"}}` |

Reading a file that does not exist returns an error ("error reading file", HTTP 500). Treat that as "not found".

**Never** call `update_settings` with `layer_name` or `layer_components`. That replaces the app's `mqtt` layer definition and drops its driver URL, after which NF writes to ingested points no longer reach the app. Changing the layer also restarts the app's runtimes.

---

## 3. Recipes

Each recipe is a sequence of tool calls. `APP`, `ADMIN_HOOK` and `ENGINE_HOOK` come from §2.1. In the examples, admin calls are shortened to `admin <action> <json>`. Each one means:

```json
{"tool": "manage_hooks", "args": {"action": "run", "application_id": "APP", "hook_id": "ADMIN_HOOK", "timeout_seconds": 60,
  "args": {"action": "<action>", "json": "<json, stringified>"}}}
```

### 3.1 Inspect state

1. `admin status {"messages": 20, "audit": 20}`:
   - `engine.ok`, `engine.state`, `engine.fatal`: the engine is up.
   - `connections[]`: `state` (`connecting | connected | reconnecting | auth_failed | tls_error | stopped`), `reason`, `lastError`, `sent`/`received`, `credentialExpiresAt`, and the provider `locks` that were applied.
   - `integrations[]`: `id`, `role`, `state` (`running`, or `error` with `error` and `code`), `points`, `lastPublish`, `errors`. Behaviors add their own status: scheduler rates, pinned-name drift and collisions, writeback contexts and held writes.
   - `configErrors[]`: files that failed to parse, and duplicate ids.
   - `messages[]`: the most recent messages in and out. `audit[]`: writeback decisions.
2. `admin list-protocols {}`: what can be used, with each protocol's parameters (name, type, default, roles), connection constraints and route names.
3. Read the configuration. Take the `files[]` of `manage_app list`, then `read_file` each of `/local/connections/*.json` and `/local/integrations/*.json`. **Do not read `/local/secrets/*` unless the task needs it.**

### 3.2 Create a connection profile and its secret

1. Write the secret, one value per file:
   ```json
   {"tool": "manage_app", "args": {"action": "write_file", "application_id": "APP",
     "path": "/local/secrets/emqx-prod/password", "content": "the-password"}}
   ```
   Conventional refs: `<connId>/password`, `<connId>/ca.pem`, `<connId>/cert.pem`, `<connId>/key.pem`. A ref must not contain `..` and must match `^[A-Za-z0-9_./@-]+$`.
2. Write the profile. The schema is `lib/connection/profile.schema.json`, and `docs/providers.md` lists the fields for each provider.
   ```json
   {"tool": "manage_app", "args": {"action": "write_file", "application_id": "APP",
     "path": "/local/connections/emqx-prod.json",
     "content": "{\n  \"id\": \"emqx-prod\",\n  \"name\": \"EMQX prod\",\n  \"provider\": \"emqx\",\n  \"protocolVersion\": \"5\",\n  \"transport\": \"tls\",\n  \"host\": \"abc123.ala.eu-central-1.emqxsl.com\",\n  \"port\": 8883,\n  \"clientId\": \"nf-site-a\",\n  \"username\": \"nf\",\n  \"password\": {\"secretRef\": \"emqx-prod/password\"},\n  \"tls\": {\"minVersion\": \"TLSv1.2\"},\n  \"publish\": {\"qos\": 1, \"retain\": false}\n}\n"}}
   ```
   - `id` must equal the file name without `.json`. The engine falls back to the file name, but `test-connection {connection}` and `validate {integration}` open `<id>.json`.
   - Only `id` and `provider` are required. Everything else falls back to preset defaults, and presets **lock** fields the provider does not allow. Locked values win and are reported as `locks` in `status` and as warnings.
   - **`clientId` placeholders:**
     - `{{ conn.id }}` always works.
     - `{{ integration.id }}` resolves in the engine, but **not** in `test-connection`.
     - `{{ site.id }}` is **not** set on sites, so it fails with `clientId '…' has unresolved placeholders`.
     - Prefer a literal client id that is unique per site.
   - Client ids must be unique on the broker. Two clients with the same id keep kicking each other off (MQTT 5 reason 0x8E "Session taken over").

### 3.3 Test the connection

```
admin test-connection {"connection": "emqx-prod"}
```

The test runs in stages, `dns → tcp → tls → connack → suback → echo`, and stops at the first failure. Every stage has a human-readable `detail` (§7.1).
- `suback` and `echo` use the topic `nf-mqtt-bridge/test/<clientId>`. A broker ACL that allows only production topics fails those two stages even though the real integration would work. Read the `detail` before concluding anything.
- IoT Hub skips the echo stage, because it never routes device-to-cloud messages back. ClearBlade subscribes to `/devices/<id>/commands/#`.
- **The test connects with the profile's client id.** If the engine is already connected with that profile, the broker drops the engine's session for a moment, and the engine reconnects. To avoid that, pass a copy of the profile with another client id: `admin test-connection {"profile": {…the profile…, "clientId": "nf-site-a-test"}}`. This does not help for presets that derive the client id: IoT Hub (device id) and ClearBlade (device path).

### 3.4 Create an integration

Always create it **disabled**. Validate and preview (§3.5) before you enable it.

```json
{"tool": "manage_app", "args": {"action": "write_file", "application_id": "APP",
  "path": "/local/integrations/udmi-hv.json", "content": "<the JSON below>"}}
```

```json
{
  "id": "udmi-hv",
  "name": "UDMI to HV backend",
  "enabled": false,
  "protocol": {"id": "udmi", "version": "^1"},
  "role": "edge",
  "connection": "emqx-prod",
  "params": {"registry_id": "HV", "writeback_enabled": false},
  "select": {"layer": "model", "query": {"field": {"property": "equipRef", "exists": true}}},
  "readOnly": false,
  "writePolicy": {"lifetime": "30m"},
  "mapping": {"assets": [], "pointTemplates": []},
  "pinned": {},
  "overrides": {},
  "validate": "warn"
}
```

Integration fields (read by `lib/engine`):

| Field | Meaning |
|---|---|
| `id` | Must equal the file name. Used in the layer attribute `integration`, in command names and in state files. |
| `enabled` | `false` = not started. Preview and validate still work. |
| `protocol` | `{id, version}`. `version` is an exact version or a semver range. Without it, the highest version wins, **even an invalid one**. Pin `version` once a site is live. |
| `role` | `host` or `edge`. |
| `connection` | Connection profile id. |
| `params` | The protocol's parameter values (see `list-protocols`). Defaults fill the rest. Durations take `30s`/`5m`, and templates see them in ms. |
| `select` | Edge only: the NF points to export, as `{layer?, query}` (an NF structured query, the same as the point API's `structuredQuery`), or `{uuids: [...]}`. It overrides the protocol's `export.select`. The selection is re-run every `reselectIntervalMs` (default 5 min), so new points are picked up without a reload; `reload` picks them up at once. |
| `readOnly` | `true` = **no writes into NF and no inbound command routes**. Edge: write/config/command inbound routes are neither subscribed nor run (a "diode", e.g. SDLT). Host: data routes are still subscribed and ingested; NF→MQTT writes through the driver are refused with a driver error, and command routes are skipped. Safe to set on a host to ingest without ever publishing commands. |
| `writePolicy` | Integration-level write policy (§5.6). It merges key by key over the protocol's policy. |
| `mapping` | `{templates: [...], assets: [...], pointTemplates: [...]}`: the Electracom-style relational model.<br>• `templates`: one row per message type (`messageType`, `topic`, `payload`, `qos`, `retain`) that replaces that route's topic and/or payload for this integration, merged before `overrides`. Outbound topics are `{{ }}` templates, inbound topics `{name}` patterns; payloads are JSON or YAML. An unknown message type fails `validate`.<br>• `assets[].payloadTypes`: which messages the asset gets, e.g. `"metadata, state, events/pointset, config"`. Unlisted outbound routes publish nothing for it; an unlisted inbound route (e.g. `config`) for its device is refused. Empty = all.<br>• An asset row matches a device by its `match` predicate over point attributes, else by `device`. A point template matches by the asset's `subtype` plus its own `match`. The first match wins.<br>• Matched rows appear in templates as `p.asset` / `group.asset` and `p.map`.<br>• `asset.device` **replaces** the device id. A point template's `name` is only exposed as `p.map.name`: `export.name` decides the external name (e.g. `{{ $coalesce(p.map.name, …) }}`, as `udmi` does), so sanitizing still applies. `map.units` and `map.writable` override the point's own.<br>• Match values: an exact string, a list, `"*"` (present), `"/regex/"`, or `{exists}` / `{in}`.<br>• CSV import and export: `mapping-import` / `mapping-export`. |
| `pinned` | `{uuid: name}`: operator-pinned external names (`pinned_names` behavior). |
| `overrides` | A partial protocol definition, deep-merged over the protocol with the same rules as `extends` (§5.7). Use it to customize one site without forking the protocol. |
| `validate` | `warn` (default) \| `drop` \| `off`: what happens to an outbound message that fails the protocol's validation rules. |
| `writeSource` | Host only: `driver` (default; NF writes arrive via the layer driver) or `actions` (follow the command service's action stream instead). |
| `enabledOutbound` | `false` refuses every publish. This is an emergency stop for an integration that is misbehaving. |
| `intervalMs` | Fallback interval for `interval`/`heartbeat` routes **only when the protocol has no `scheduler` behavior**. The default is `params.interval_ms`, else `params.sample_rate_sec`×1000, else 60000. Without a scheduler the engine also publishes a full snapshot of those routes on every (re)connect, and `cov` routes publish on change. |
| `reselectIntervalMs` | How often the point selection query is re-run so points created after start are exported without a reload (default 300000; `0` disables). New points join their groups (Sparkplug: the device is reborn on its next publish). |

### 3.5 Validate, then preview, then enable

1. `admin validate {"integration": "udmi-hv"}`. This checks that:
   - the connection exists;
   - the protocol resolves and is valid;
   - the parameters pass;
   - the connection satisfies the protocol's constraints (MQTT version, QoS, retain, provider);
   - the role compiles with its behaviors.

   It returns `{valid, errors: [{path, message}], warnings: [...]}`. Warnings include exporter issues such as name collisions and points with no device.
2. Preview the outbound messages for one device, rendered from **live NF values** without publishing anything:
   ```
   admin preview {"integration": "udmi-hv", "device": "AHU-1"}
   ```
   - Check every `publishes[].topic` and `payload`.
   - `valid: false` comes with `issues` from the protocol's validation rules.
   - An integration that is not running is previewed by a temporary offline instance (`offline: true`).
   - Add `"route": "pointset"` to preview one route.
3. Preview inbound messages: paste a sample message.
   ```
   admin preview {"integration": "udmi-hv", "inbound": {"topic": "/r/HV/d/AHU-1/config", "payload": {"pointset": {"points": {"zone_air_temperature_setpoint": {"set_value": 21}}}}}}
   ```
   This returns the `points` that would be upserted (host), the `writes` that would be made (edge), the `matched` routes and any `errors`. Nothing is written.
4. Enable: set `"enabled": true` in the file (`write_file`), then `admin reload {}`. Check that `started` contains the id and that `failed` is empty.
5. `admin status {"messages": 20}`: the integration is `running`, its connection is `connected`, and messages are flowing.

### 3.6 Reload after any file change

```
admin reload {}
```

Reload re-reads the protocols, connections and integrations, then:
- stops removed or disabled integrations;
- restarts changed ones, and those whose connection profile changed;
- starts new ones.

A reload does not touch integrations that did not change. `failed[]` lists integrations that could not start, with the reason. `configErrors[]` lists files that could not be parsed.

### 3.7 Read logs

- **Engine logs.** These are the live console of the long-running engine:
  ```json
  {"tool": "manage_hooks", "args": {"action": "logs", "application_id": "APP", "hook_id": "ENGINE_HOOK", "timeout_seconds": 20}}
  ```
  Lines look like `[mqtt-bridge] WARN <message> {fields}`. For more detail, set the app option `logLevel` to `debug` with `update_settings {"configuration": {"logLevel": "debug"}}`. The engine hook restarts the engine when it sees the change, on its next run, within a minute. Set it back to `info` afterwards.
- **Watchdog history.** `manage_hooks {"action": "runs", "application_id": "APP", "hook_id": "ENGINE_HOOK"}`. Each `returnValue` is `{running, starting, port, integrations, failed, restarts, lastError}`.
- **Message log.** `admin messages {"integration": "udmi-hv", "limit": 50}` gives recent in/out messages with route, size, status and errors.
- **Admin failures.** Run `manage_hooks runs` on `ADMIN_HOOK`.

### 3.8 Import or export a protocol

- **Export** (for a review, a backup or a fork):
  ```
  admin export-protocol {"id": "udmi", "flatten": false}
  ```
  It returns `{yaml}`. With `flatten: true`, `extends` is applied, so you get one self-contained file.
- **Example protocols** (`protocols/examples/`: `generic-json`, `minimal`, `ms-sdlt`, `udmi-electracom`, and the templates `smart-building`, `energy-meter`, `hvac`, `lighting-control`, `industrial-equipment`, `environmental-sensor`) are part of the library: `list-protocols` shows them with `source: "example"` and integrations use them by id. Import a copy (with a new id or version) only to change one.
- **Import your own:** `admin import-protocol {"content": "<yaml or json>", "filename": "acme.yaml"}`.
  - It validates first, and does not write an invalid definition (`ok: false` plus `errors` with `path` and `line`).
  - `force: true` stores it anyway, but it then stays invalid and unusable.
  - It writes `local/protocols/<id>-<version>.yaml`.
- After an import, run `admin reload {}` so that running integrations see it.
- To **change** an imported protocol, bump `metadata.version` and import again, so that the old file stays. Or overwrite the file with `write_file` to the same path. In both cases run `fixtures` and `reload` afterwards.
- To **remove** one, `delete_file /local/protocols/<id>-<version>.yaml`, then `reload`.

### 3.9 Run fixtures

```
admin fixtures {"id": "udmi"}
admin fixtures {"path": "local/protocols/acme-1.0.0.yaml"}
admin fixtures {"path": "protocols/examples/generic-json.yaml", "only": "host-object,host-array-paths"}
```

`results[]` has one entry per fixture: `{name, ok, diff[], errors[]}`. `diff` lists each path that did not match, as expected versus got. `path` works for files that are not in the registry: a draft you have just written to `local/drafts/`. Fixture extras: `driverWrites` (host NF writes, run first), then `inbound` (e.g. the device's echo), then `advance: <duration>`; failed writes (confirm timeout) appear as `writeErrors`. `expect.matched: []` asserts that no route matched. Edge fixtures seed exported points with `given.points` (PointView subsets) so inbound writes can resolve.

### 3.10 Reset pinned names

Edge integrations with `pinned_names` freeze each point's external name the first time it is published. The point may be renamed in NF later, but consumers keep seeing the same name.

```
admin reset-pinned {"integration": "sdlt", "uuids": ["<point uuid>"]}
admin reset-pinned {"integration": "sdlt"}
```

- The first form resets the given points. The second resets **all** of them.
- The integration must be running.
- After a reset, names are recomputed from the current template and NF names. Consumers see new tag names, and the history under the old names stops.

> **Never reset pinned names on an integration with live consumers without telling the customer first.** For Microsoft SDLT, a tag rename is a contract change. To give **one** point a specific name, put it in the integration's `pinned` map (`{"<uuid>": "<name>"}`) and reload. This is safer than a reset.

### 3.11 Uninstall and clean up

Deleting the app does **not** delete its `mqtt` layer. Points ingested by host integrations stay in the point database.

1. Disable the integrations: set `enabled: false`, or set the app option `enabled` to false. Then wait for writes to be released.
2. While the app still exists: `admin cleanup {"confirm": "mqtt"}`. This deletes the `mqtt` layer (`DELETE /api/v1/point/layers/mqtt`). The point data itself is kept.
3. `manage_app {"action": "delete_app", "application_id": "APP"}`. This is irreversible, and it deletes `local/`, so the secrets go with it.

If the app is already gone, delete the layer through the NF API: `DELETE /api/v1/point/layers/mqtt`.

---

## 4. Guardrails

1. **No secrets in protocol files or integration files.** Only `local/secrets/` with `{"secretRef"}`. Exports are shared with other sites and with customers.
2. **Export-only integrations get `"readOnly": true`.** Prefer protocols with no inbound routes for them (`ms-sdlt` has none). Do not add inbound routes to a "diode" integration. On a host, `readOnly` keeps ingest running and only blocks writes (§3.4).
3. **Preview before you enable.** Every new or changed integration runs `validate {integration}` and `preview` while `enabled: false`. Show the user one rendered message per route before you go live.
4. **Never reset pinned names on live consumers without notice** (§3.10).
5. **Writes always go through the NF command service, at the configured priority.**
   - Never write points directly, and never work around the write policy.
   - Pick a priority that does not override life-safety or operator priorities. Ask the user. The protocols' defaults are 10–13.
   - Prefer a `lifetime` (for example `30m`) to `none`, so that a stuck integration cannot hold a point forever.
6. **Respect the kill switches.** If any of these is set, leave it, unless the user explicitly asks you to change it:
   - the app option `enabled: false`;
   - an integration with `enabled: false`, `readOnly: true` or `enabledOutbound: false`;
   - `writePolicy.enabled: false`;
   - a protocol parameter such as `writeback_enabled: false` (UDMI) or `writable: false` (host).

   If you are unsure, read-only is the safe state.
7. **Do not edit `protocols/` or `local/state/`.** Use `import-protocol` and integration `overrides` instead.
8. **Do not patch the app's layer** (§2.4).
9. **Make one change at a time.** After each change: `reload`, then `status`. If a change breaks a running integration, restore the previous file (you read it before writing it) and `reload`.
10. **Broker hygiene:**
    - Use unique client ids.
    - Keep QoS ≥ 1 for anything a customer depends on.
    - Do not publish retained messages to topics you do not own.
    - Test topics belong under `nf-mqtt-bridge/test/`.

---

## 5. Authoring a protocol

The full guide is [`protocols/AGENTS.md`](protocols/AGENTS.md). This section is a summary and a reference.

### 5.1 Workflow: fixtures first

1. **Collect examples.** Take every sample message in the customer's spec (topics and payloads, in both directions) and every rule ("numbers only", "heartbeat ≤ 60 s", "names must not contain spaces").
2. **Start from the closest protocol.** If an existing protocol is close, use `extends: <id>` and override only what differs (§5.7). Otherwise copy `protocols/examples/generic-json.yaml` (simple JSON) or `minimal.yaml`.
3. **Turn the examples into fixtures** before you write any routes. For each sample:
   - Outbound (edge): a fixture with `role: edge`, `route`, synthetic `context.points` / `context.group` / `context.now`, and `expect.topic` + `expect.payload` copied from the spec. Add `exact: true` when the spec is strict, and `valid: true`.
   - Inbound (host): `role: host`, `inbound: {topic, payload}`, and `expect.points: [{key, name, value, ts, units}]`.
   - Inbound commands (edge): `inbound`, plus `expect.matched` and `expect.errors: ["unknown write target <device>/<name>"]`. **Fixtures cannot seed exported points**, so a write target never resolves in a fixture. Check the resolved write with `preview {inbound}` against a real integration.
   - Host writes: `driverWrites: [{point: {uuid, attrs: {...}}, value}]` with `expect.publishes: [{topic, payload}]`.
   - Encode each spec rule as a `validation:` rule (§5.8). A fixture with `valid: true` then proves the example passes it.
4. **Write routes until the fixtures pass.** Draft the file, then:
   - `admin check-draft {"content": …}`: validation errors with `path` and `line`, every fixture's result and output, and routes without a fixture, in one call that saves nothing;
   - or the long way: write it to `/local/drafts/acme.yaml` (any path outside `local/protocols/` is ignored by the engine), `admin validate {"content": …}`, then `admin fixtures {"path": "local/drafts/acme.yaml"}`;
   - iterate until `ok` is `true` (every fixture passes) and no route is left without a fixture.
5. **Cover every route.** Each route needs at least one fixture. The conformance suite fails bundled protocols that leave a route uncovered.
6. **Import** (§3.8), create the integration disabled, `validate {integration}`, `preview` against live points, and only then enable it.

Offline, in a checkout:

```sh
npx nf-mqtt-bridge validate my.yaml
npx nf-mqtt-bridge fixtures my.yaml
npx nf-mqtt-bridge render my.yaml --route values --context ctx.json --params '{"prefix":"x"}'
npx nf-mqtt-bridge render my.yaml --role host --inbound msg.json
npx nf-mqtt-bridge decode --codec sparkplug_b --hex 0802…
```

### 5.2 Skeleton

```yaml
apiVersion: nf.mqtt/v1            # exact
kind: ProtocolDefinition          # exact
metadata: {id: acme-json, name: "ACME JSON", version: 1.0.0, description: "...", tags: [acme]}
extends: null                     # or a base protocol id (optionally "id@^1")
parameters:                       # user inputs -> params.<name>
  - {name: prefix, type: string, default: acme, required: true, pattern: "^[^+#]+$"}
connection: {protocolVersions: ["3.1.1", "5"], minQos: 1}
codecs: {j: {type: json, nan: drop}}
functions: {}                     # macros (raw JSONata bodies)
writePolicy: {priority: 12, lifetime: 30m, allow: "{{ p.writable }}"}
roles:
  edge: {behaviors: {}, export: {}, outbound: [], inbound: []}
  host: {behaviors: {}, identity: {}, inbound: [], writes: {}}
validation: []
fixtures: []
```

Parameter types: `string | integer | number | boolean | duration | enum | string[] | json`. Options:
- `roles: [edge]` scopes a parameter to one role.
- `advanced: true` hides it in the UI.
- Templates see `duration` values in **milliseconds**.

The JSON Schema is `protocols/schema/protocol.schema.json`, and the complete specification is `docs/protocol-format.md`.

### 5.3 Template cheat-sheet

Templates are **JSONata** inside `{{ }}`. Full guide: `docs/templates.md`.

**Interpolation**

| Template | Result |
|---|---|
| `"{{ p.value }}"` (exactly one expression) | The typed value: `13.4`, `true`, an object… |
| `"{{ params.prefix }}/{{ group.device }}/values"` | A string. `null`/`undefined` → `""`, objects → JSON. |
| `"{{ missing.path }}"` | `undefined`, so **the key is omitted** |
| `"{{ null }}"` | JSON `null` |
| `"$omit"` (literal, or as an expression result) | Removes the key or element |
| raw JSONata without braces | **Not accepted**, except in `$expr` and in `functions` bodies |

Fields that **must** be expressions: `when`, `foreach.path`, `foreach.where`, `point.key`. `export.select` may be a literal query object or an expression.

**Directives** (in payload templates)

```yaml
points:                                   # object built from a list
  $eachMap: "{{ points }}"
  $as: p
  $if: "{{ p.value != null }}"            # per-element filter
  $key: "{{ p.externalName }}"
  $value: {present_value: "{{ p.value }}"}
tags:                                     # array built from a list
  - $each: "{{ points }}"
    $as: p                                # default name: item; $index is bound
    name: "{{ p.externalName }}"
    value: "{{ p.value }}"
names:
  - {$each: "{{ points }}", $value: "{{ item.externalName }}"}   # non-object elements
block: {$if: "{{ params.verbose }}", detail: "{{ p.attrs }}"}     # omitted when falsy
merged: {$merge: [{a: 1}, {b: "{{ now }}"}]}                      # deep merge
"{{ p.externalName }}": {v: "{{ p.value }}"}                      # templated key
payload: {$expr: "{'n': $count(points)}"}                         # whole payload = raw JSONata
patch: {set_value: "$delete"}                                     # document patches only: remove the key
```

**Context variables**

| Everywhere | `params`, `integration {id, name, role}`, `conn {id, clientId, provider}`, `now` (ms), `session {started, epoch}` |
|---|---|
| Inbound routes | `t` (topic captures), `topic`, `msg` (decoded payload), `props` (MQTT 5 properties), the `foreach` item (`as`) |
| Outbound routes | `points` (a PointView array), `group {key, device, asset}`, `trigger`, `partial`, `event` |
| Per point (`export.device` / `export.name`, `$each` items) | `p`: `uuid, name, layer, attrs` (other layers prefixed, e.g. `model.equipRef`), `class, markers, units` (NF enum name), `value, ts` (ms), `quality` (1/0), `status, writable, device, externalName, asset, map, changed, trigger, historical` |
| Host writes | `writes: [{point, value, priority, relinquish, command}]`, `group` |
| Behaviors | `seq`, `alias`, `config`, `writeback`, `host`, `captured`, … (`docs/behaviors.md`) |

**Function library** (on top of all JSONata built-ins)

| Function | Example → result |
|---|---|
| `$ts(ms, {zone, digits})` | `$ts(now)` → `"2024-10-08T15:06:40.000Z"`; `$ts(now, {'zone': 'Europe/London'})` → `"…16:06:40.000+01:00"` |
| `$epoch(ms, 's'\|'ms')` | `$epoch(now, 's')` → `1728400000` |
| `$parseTime(x)` | ISO, epoch s or ms → ms |
| `$pad(n, width, char?)` | `$pad(3, 2)` → `"03"` |
| `$sanitize(s, chars, repl?)` | `$sanitize('Zone 1', ' ')` → `"Zone_1"` |
| `$slug` `$snake` `$camel` | `'Supply Air Temp'` → `supply-air-temp` / `supply_air_temp` / `supplyAirTemp` |
| `$lower` `$upper` `$trim` | case and whitespace |
| `$uuid5(ns, name)`, `$md5uuid(ns, name)` | name-based UUIDs (v5 / v3) |
| `$bool01(v, 'normal'\|'inverted')` | `true` → `1` (inverted: `0`) |
| `$num(v, default?)`, `$round(n, digits)` | coerce to a number / round |
| `$units(nfUnits, 'udmi'\|'dbo'\|'symbol'\|'bacnet')` | `DEGREES_CELSIUS` → `Degrees-Celsius` / `degrees_celsius` / `°C` / `62` |
| `$unitsFrom(s, vocab?)` | `'°C'` → `DEGREES_CELSIUS` |
| `$attr(p, name)` | attribute across layers; `'model.equipRef'` selects the model layer |
| `$coalesce(a, b, …)` | first value that is not undefined, null or `""` |
| `$enumIndex(p, label)`, `$enumLabel(p, i)` | enum conversions |
| `$deviceInfo(points, 'make'\|'model'\|'firmware'\|'serial'\|…)` | what the device reports (BACnet `device_prop_*` attributes on its points); `N/A`/empty count as missing |
| `$relPath(p, '~parent/displayName')` | Niagara-style relative name (Fox `path`, else equipment → site), or `tag:<attribute>` |

Definition macros:

```yaml
functions:
  topic: {params: [dev, suffix], body: "params.prefix & '/' & dev & '/' & suffix"}
# use: topic: "{{ $topic(group.device, 'events') }}"
```

### 5.4 Topic patterns (inbound)

| Segment | Matches | Binds |
|---|---|---|
| `literal` | exactly that level | — |
| `{name}` | one level | `t.name` |
| `{name:A\|B}` | one level, from the list | `t.name` |
| `{name?}` | one level or nothing; trailing levels only | `t.name` (`""` when absent) |
| `{name...}` | the remaining levels; last segment only | `t.name` = the rest, joined by `/` |
| `{{ expr }}` | rendered once from `params`/`integration`/`conn` at start | — |

- A leading `/` is an empty first level (UDMI: `/r/{registry}/d/{device}/config`).
- Subscriptions are derived automatically (`{x}` → `+`, optional and rest → `#`) and deduplicated. Set `subscribe:` on the role or the route to override them.
- Every matching route runs, in definition order, until one with `final: true`.
- Publish topics are rendered strings and must not contain `+` or `#` after rendering.

### 5.5 Behaviors: which to use when

Enable them per role under `behaviors:`, as `name: {options}`. The order in which you list them is the order in which their hooks run. Options are in `docs/behaviors.md`.

| Behavior | Role | Use it when |
|---|---|---|
| `scheduler` | edge | **Almost always, on edge roles.** It provides full publishes (`full_every`), COV with deadband, heartbeat (`max_interval`), a rate limit (`min_interval`) and republish on reconnect. Without it, the engine falls back to a fixed timer (`intervalMs`), a full snapshot on connect, and immediate COV. |
| `pinned_names` | edge | Consumers key on names that must survive NF renames (SDLT, Electracom, UDMI). Pair it with `export.pin: true`. |
| `writeback` | edge | Inbound commands write NF points, and you need the full write policy: `onLocalOverride`, `onDisconnect`, confirmation, `value_state`/etag, audit. Without it, the engine applies a simple subset: allow, priority, context, lifetime, relinquish, dedupe. |
| `outbound_writes` | host | NF writes to ingested points become MQTT commands with confirmation (`echo`, `ack_field`), or patch a device document (UDMI backend). Without it, the engine publishes the `writes:` block with `confirm: none \| echo`. |
| `store_and_forward` | edge | The consumer must not lose data during broker outages. It queues to disk and replays with the original timestamps. Set `scheduler.pauseOffline: false`. |
| `sequence`, `alias_table`, `birth_certificates`, `session_death`, `host_state` | both | Sparkplug B only: seq numbers, alias tables, NBIRTH/DBIRTH and rebirth, bdSeq and death, STATE. Use `sparkplug-b` rather than assembling these yourself. |
| `document`, `config_apply` | both | UDMI-style full documents (`state` / `config`), config parsing, rates, point selection, logentries. Use `udmi` (or `extends: udmi`). |

### 5.6 Write policy

All writes go through the NF command service. A policy is set at four levels, and the most specific wins, key by key:

1. the protocol's `writePolicy`;
2. the `writeback` behavior's `writePolicy`;
3. the integration's `writePolicy`;
4. the point's `p.map.writePolicy`, from the mapping.

| Option | Values | Notes |
|---|---|---|
| `enabled` | bool or template | The kill switch. `false` refuses every write. |
| `allow` | template | Per-point allow, e.g. `"{{ p.writable }}"`. **Set it explicitly.** Without `writeback`, an absent `allow` allows every resolved point. |
| `priority` | 1–16 or template | Command-service `system_priority`. Lower numbers win. |
| `context` / `contextName` | `integration \| device \| point \| message` / template | One command per context. An existing command with the same name is adopted after a restart. |
| `lifetime` | `none` \| duration \| template (ms, ISO time, or duration) | When the write expires. Prefer a finite lifetime. |
| `extendOnWrite` | bool | Refresh the lifetime on every write. |
| `onConflict` | `yield \| hold` | `yield` = drop our write if another command writes the point. |
| `onLocalOverride` | `yield \| hold \| reassert` | What to do when the BMS or an operator writes the point (needs `writeback`). |
| `overrideDetect` | `[command]` \| `[command, value]` \| `value` | What counts as that write: another NF command, and/or the value changing **outside NF** (BMS front end, controller). `value` compares held points' latest values with ours every 15 s. |
| `overrideAfter` / `overrideTolerance` | duration / number | `value`: how long the value must stay different (default `60s`), and the absolute difference still treated as ours. |
| `relinquish` | `onNull`, `onAbsent`, `never` | `onAbsent` needs a full-document route (`writeback.fullDocument`). |
| `onDisconnect` | `keep \| release \| release_after:5m` | Needs `writeback`. |
| `dedupe` | bool | Skip unchanged values (retained redelivery, repeated configs). |
| `confirm` | `none \| command_reply \| point_error_window:6s \| echo:10s` | Feeds `value_state`. |

Every write is applied at a priority and is visible in the command service. Before you change any of `priority`, `lifetime`, `onConflict` or `onLocalOverride` on a live site, read §4.5.

### 5.7 Variants: `extends` and `overrides`

- `extends: udmi` loads the base and deep-merges your file over it:
  - objects merge key by key, and scalars replace;
  - **arrays of objects with `name` merge by name**: parameters, routes and validation rules;
  - `$remove: true` deletes an element that is matched by name;
  - `$replace: true` on an object replaces it instead of merging (`udmi-electracom` uses it on route payloads);
  - other arrays replace;
  - `metadata` is never inherited.
- An integration's `overrides` applies the same merge, for one site only. This is the right tool for "this customer's topic differs":
  ```json
  "overrides": {"roles": {"edge": {"outbound": [{"name": "pointset", "topic": "{{ params.site }}/{{ group.device }}/events/pointset"}]}}}
  ```
- Prefer `overrides` for a one-site tweak, `extends` in a new imported protocol for a reusable customer variant, and never a copy of the whole file.

### 5.8 Validation rules

These rules run on every rendered outbound payload: in preview, in fixtures, and at runtime (according to the integration's `validate`).

```yaml
validation:
  - {rule: json_schema, schema: "udmi/1.5.2/events_pointset.json", routes: [pointset]}   # path under protocols/schema/
  - {rule: forbidden_chars, path: "$..Datapoint", chars: " ?=\",\n\r"}
  - {rule: unique, path: "$..Datapoint", scope: integration}        # message | device | integration
  - {rule: numeric, path: "$..Value"}
  - {rule: enum, path: "$..TelemetryType", values: [Electrical, Mechanical]}
  - {rule: timestamp, path: "$..EventTime", format: iso_utc, digits: [3, 4]}
  - {rule: max_bytes, value: 262144}
  - {rule: expr, expr: "{{ $count(payload.points) > 0 }}", message: "empty message"}
```

`path` is JSONPath-lite (`$.a.b`, `$..key`, `[*]`). `routes:` restricts a rule to some routes, and `name:` labels it in issues.

### 5.9 Definition errors

`validate` and `import-protocol` report errors as `{path, message, line}`, where `path` points into the definition. Typical errors:

| Message (example) | Path (example) | Fix |
|---|---|---|
| `unterminated "{{" in "{{ params.prefix }/…"` | `roles.edge.outbound[0].topic` | Close every `{{ … }}`. |
| `JSONata syntax error at position 9: Unexpected end of expression` | `roles.edge.outbound[0].payload.points[0].value` | Fix the expression. The position counts from the start of the expression. |
| `pattern "…/{device}/#": literal level "#" contains a wildcard; use {name}` | `roles.host.inbound[0].topic` | Use `{rest...}` instead of `#`, and `{x}` instead of `+`. |
| `pattern "…": {rest...} must be the last level` | `roles.host.inbound[0].topic` | Move `{x...}` / `{x?}` to the end. |
| `must be "interval", "cov", "heartbeat", "birth", "death", "connect" \| match pattern "^event:…"` | `roles.edge.outbound[0].trigger[1]` | Use a valid trigger. |
| `unknown property 'bogus'` | `roles.edge.outbound[0].bogus` | Misspelled key: the schema is strict. |
| `extends: base protocol 'x' not found` | `extends` | Import the base first, or fix the id. |
| `Attempted to invoke a non-function (in {{ $nofn(1) }})` | runtime / fixture error | An unknown function. Check the spelling against §5.3 and `functions:`. |
| `unknown behavior 'x'` | `roles.<role>.behaviors.x` | Use a name from §5.5. See also §7.5. |

---

## 6. Worked examples

### 6.1 UDMI for a customer variant (Electracom style)

Electracom uses UDMI 1.5.2 with two differences:
- topics of the form `{site}/{system}/{floor}/{device}/<type>`;
- config writes in `value`, not `set_value`.

On top of that it adds local-offset timestamps, a metadata document, DBO units and TTL relinquish. The bundled example `protocols/examples/udmi-electracom.yaml` implements all of this as `extends: udmi`.

1. It is in the library already (examples load with `source: example`): `admin fixtures {"id": "udmi-electracom"}`. Import a copy only to change it.
2. What makes it a variant: the full file is in the repo. The core of it is:
   ```yaml
   extends: udmi
   parameters:                      # merged by name with udmi's
     - {name: timezone, type: string, default: Europe/London, roles: [edge]}
     - {name: writeback_enabled, default: true}          # changes the base default only
   roles:
     edge:
       behaviors:
         config_apply: {setValueKey: value, selection: false}   # `value` instead of `set_value`
       outbound:
         - name: pointset                                       # same name -> merged over udmi's route
           topic: "{{ $etopic('events/pointset') }}"            # site/system/floor/device/events/pointset
       inbound:
         - name: config
           topic: "{site}/{system}/{floor}/{device}/config"
           write: {target: "{{ k }}", device: "{{ t.device }}", value: "{{ pc.value }}"}
   writePolicy: {lifetime: "{{ params.relinquish_after > 0 ? params.relinquish_after : 'none' }}", onLocalOverride: yield, overrideDetect: [command, value], overrideAfter: 60s}
   ```
   For a customer whose topic differs again, do not fork. Put the topic in the integration's `overrides` (§5.7), or write a small `extends: udmi-electracom` protocol.
3. Topic segments come from the **asset mapping**: `site`, `system` and `floor` on each asset row. Import the customer's CSV:
   ```
   admin mapping-import {"assets": "device,subtype,match.equipRef,site,system,floor,guid,name,room\nahu-1003001,AHU,AHU-1003001,hv,bms,3,ifc://…,AHU-31,B2-01\n", "point_templates": "subtype,match.class,name,writable\nAHU,supplyAirTemp,supply_air_temperature_sensor,false\n"}
   ```
   Then put the returned `mapping` in the integration.
   - The asset's `device` becomes the UDMI device id.
   - The point template's `name` becomes the point name in the payload, because the `udmi` `export.name` starts with `$coalesce(p.map.name, …)`.
   - Headers are matched loosely ("Serial Number" → `serial`, "IFC GUID" → `guid`). Unknown columns pass through as `group.asset.<column>`.
   - The Electracom templates read `group.asset.serial_no`, `make`, `model`, `firmware` and `location_site`. A CSV "serial" column arrives as `serial`, so name that column `serial_no` exactly, or it is ignored.
4. The integration (disabled):
   ```json
   {"id": "electracom-hv", "name": "Electracom HV", "enabled": false,
    "protocol": {"id": "udmi-electracom", "version": "1.0.0"}, "role": "edge", "connection": "emqx-prod",
    "params": {"registry_id": "HV", "site_name": "GB-LON-HV", "timezone": "Europe/London", "writeback_enabled": false},
    "select": {"layer": "model", "query": {"field": {"property": "equipRef", "exists": true}}},
    "mapping": {"assets": ["…from mapping-import…"], "pointTemplates": ["…"]}}
   ```
   Then `validate`, then `preview {"integration": "electracom-hv", "device": "ahu-1003001"}`.
   - The topic must be `hv/bms/03/ahu-1003001/events/pointset`, and timestamps must carry the local offset (`…+01:00`).
   - The `metadata` route is checked against the UDMI schema. `system.location.site` is required, so set `site_name` or a `location_site` column. The asset `name` must look like `AHU-31` (`^[A-Z]{2,6}-[1-9][0-9]*$`).
5. Without asset rows, or for fields they leave empty:
   - `state` takes serial, make, model and firmware from the device itself (`device_info_from_device`, default on): the BACnet Device object's properties that the driver copies onto every point. A device that answers `N/A` falls through to `default_text`.
   - Topic segments can come from the BMS: `site_path`, `system_path`, `floor_path` (and `device_path` for the device id) take a relative path such as `"~parent/~parent/displayName"` or `"tag:floorRef"` (`$relPath`, `docs/templates.md`). Asset rows still win.
6. Writes: `writeback_enabled` is the kill switch, and `relinquish_after` (default 30m) is the TTL. A local BMS write releases the broker's write (`onLocalOverride: yield`), whether it comes through NF or not (`overrideDetect: [command, value]`: a value that stays different from the broker's for `overrideAfter` = 60 s). Ask the customer for the priority BMS operators write at: a BMS write at a lower priority than the broker's does not change the value, so it is not seen.
7. Per-asset messages and templates (the "MQTT Mapping" workbook): a `Payload Types` column on the assets tab (e.g. `metadata, state, events/pointset`) limits what each asset gets; leaving out `config` refuses broker config for that device. The templates tab (`Message Type`, `Topic`, `Payload`) replaces a route's topic or payload for the integration. Import all three tabs with `admin mapping-import {"templates": "…", "assets": "…", "point_templates": "…"}`, the workbook itself with `admin mapping-import {"xlsx": "<base64>"}` (each sheet goes to the table its name or headers name; rows above the header, such as a title, are skipped), or the UI's **Import mapping files** (CSVs or the .xlsx), then `validate` and `preview`.
   - Read the import's `warnings` before using the mapping. A workbook can import without an error and still match nothing; the warnings name the reasons: columns the bridge does not know (with the known ones to rename them to), device, site, system or floor values that cannot be an MQTT topic level (`/`, `+`, `#`, spaces: an IFC GUID in the device column), point templates without a name, a template row without match columns that hides the rows after it, subtypes on point templates that no asset has, and assets without a subtype.

### 6.2 Microsoft SDLT, shape (c)

SDLT is export only (a "diode"), over MQTT 3.1.1 with QoS ≥ 1. Shape (c) is one message per device, `{payload: {timestamp, deviceName, telemetryType, quality, tags: [{name, value}]}}`, on the topic `{site_name}/{device}`. There is a heartbeat at least every 60 s, and tag names are pinned and sanitized.

1. `ms-sdlt` is in the library (an example protocol): run its fixtures, `admin fixtures {"id": "ms-sdlt"}` (`shape-c…`).
2. The connection. The lease provider's broker requires mTLS:
   - write `/local/secrets/sdlt/cert.pem`, `/local/secrets/sdlt/key.pem` and `/local/secrets/sdlt/ca.pem`;
   - then the profile:
   ```json
   {"id": "sdlt", "provider": "generic", "protocolVersion": "3.1.1", "transport": "tls",
    "host": "mqtt.lp.example.net", "port": 8883, "clientId": "nf-lp-dc1",
    "authMode": "x509",
    "tls": {"ca": {"secretRef": "sdlt/ca.pem"}, "cert": {"secretRef": "sdlt/cert.pem"}, "key": {"secretRef": "sdlt/key.pem"}, "minVersion": "TLSv1.2"},
    "publish": {"qos": 1, "retain": false}}
   ```
   The protocol requires `protocolVersions: ["3.1.1"]` and `minQos: 1`, and `validate` rejects a profile that violates them. The broker side is described in `docs/ms-sdlt-broker.md`.
3. The integration:
   ```json
   {"id": "sdlt", "name": "Microsoft SDLT", "enabled": false,
    "protocol": {"id": "ms-sdlt", "version": "1.0.0"}, "role": "edge", "connection": "sdlt",
    "params": {"site_name": "LP_DC1", "shape": "c", "tag_prefix": "LP.", "time_digits": 3},
    "select": {"layer": "model", "query": {"field": {"property": "equipRef", "exists": true}}},
    "readOnly": true,
    "mapping": {"pointTemplates": [
      {"match": {"class": "electricEnergy"}, "telemetryType": "Electrical"},
      {"match": {"class": "alarm"}, "kind": "alarm", "polarity": "normal"}]},
    "validate": "drop"}
   ```
   - `readOnly: true` makes it a diode.
   - `validate: drop` never sends a message that breaks the SDLT rules (numbers only, tag characters, unique names, EventTime format).
   - `p.map.telemetryType` defaults to `params.default_telemetry_type`.
   - `kind: alarm` + `polarity` turn booleans and multistate values into 0/1.
4. `validate`, then `preview {"integration": "sdlt", "device": "<an equipRef>"}`:
   - `payload.payload.tags[].value` are all numbers;
   - `timestamp` looks like `2024-04-09T23:50:36.876Z`;
   - names have no spaces or `?=",`.
5. Enable and reload. Then `status`: the scheduler reports `max_interval: 55s`, which is how the heartbeat stays at most 60 s.
6. Names are now pinned. Renaming points in NF does not change tags. **Do not `reset-pinned`** without the customer's agreement.

### 6.3 Ingest an unknown JSON telemetry feed (generic-json)

The feed in this example publishes `plant/<device>/data` with `{"readings": [{"id": "chwst", "v": 6.7, "t": 1728400000, "u": "degC"}]}`.

1. Use `generic-json` from the library (an example protocol; import a copy only to change it).
2. Look at the real traffic before you configure anything. Subscribe with a broker tool, or ask the user for samples. Write down which part of the topic is the device, where the array of readings is, and the paths to name, value, time and units.
3. The integration (host), disabled:
   ```json
   {"id": "plant", "name": "Plant JSON feed", "enabled": false,
    "protocol": {"id": "generic-json", "version": "1.0.0"}, "role": "host", "connection": "plant-broker",
    "params": {"topic_pattern": "plant/{device}/data", "points_path": "readings",
               "point_path": "id", "value_path": "v", "ts_path": "t", "units_path": "u"}}
   ```
   - Paths are JSONata, evaluated on each element. A message that is a bare scalar is the value itself.
   - `topic_pattern` may contain `{point}`, which names the point from the topic.
   - `generic-json` marks every ingested point writable, and has no parameter to change that. Unknown `params` are silently ignored, so adding one does nothing. To keep NF from writing back, add an override: `"overrides": {"roles": {"host": {"inbound": [{"name": "telemetry", "point": {"writable": false}}]}}}`.
4. Dry-run a real sample:
   ```
   admin preview {"integration": "plant", "inbound": {"topic": "plant/chiller-2/data", "payload": {"readings": [{"id": "chwst", "v": 6.7, "t": 1728400000, "u": "degC"}]}}}
   ```
   Expect `points: [{key: "chiller-2/chwst", value: 6.7, ts: 1728400000000, units: "DEGREES_CELSIUS"}]`. Adjust the parameters until every sample maps.
5. Enable and reload. Then `search_points` on layer `mqtt` with `integration = plant`. The points are named `<device>/<point>`, and the attributes `device_id` and `point_name` are set.
6. If the feed cannot be described with paths (for example values keyed by name in an object), write a small protocol with `extends: generic-json` and a different `foreach` (`as: [k, v]` over an object). Use fixtures first (§5.1).

### 6.4 Sparkplug host: ingest an Ignition or Chariot broker

1. The connection. On Chariot the defaults are usually `tcp` 1883 or `tls` 8883 with username and password, using the `generic` preset. Use a client id that no other host uses.
2. Decide how this integration relates to the site's **primary host**.
   - Ignition MQTT Transmission edge nodes that are configured with a *Primary Host ID* publish only while that host's `spBv1.0/STATE/<id>` is online.
   - If Ignition (MQTT Engine) is the primary host, leave `host_id` **empty**. NF then listens without publishing STATE.
   - Set `host_id` only when NF is meant to be the primary host. Never reuse another host's id.
3. Integration (host, no writes first):
   ```json
   {"id": "ignition", "name": "Ignition Sparkplug", "enabled": false,
    "protocol": {"id": "sparkplug-b", "version": "^1"}, "role": "host", "connection": "chariot",
    "params": {"group_id": "", "host_id": "", "writable": false, "node_metrics": true}}
   ```
   - `group_id` `""` or `"+"` ingests every group.
   - `writable: false` keeps NF writes from becoming DCMD/NCMD until the customer approves writes. `"readOnly": true` does the same at the integration level (ingest continues; driver writes are refused).
   - If this replaces NF's built-in sparkplug-consumer connection, set `consumer_id` to that connection's id. Point uuids are then the same, and history continues.
   - For edge nodes that run NF's built-in Sparkplug *edge* service, use `sparkplug-b-nf-legacy` (gzip protobuf, uuid metric names).
4. `validate`, enable, reload, `status`.
   - The host requests rebirths when it sees unknown nodes or aliases, or a seq gap (rate-limited by `rebirth_min_interval`). Points appear after each node's NBIRTH/DBIRTH.
   - NDEATH/DDEATH mark that node's or device's points stale.
5. Check the result with `search_points` (layer `mqtt`, `integration = ignition`). The attributes `sparkplug_group`, `edge_node_id`, `device_id`, `metric_name` and `sparkplug_datatype` are set, and units come from the `engUnit` property.
6. Enable writes later: `writable: true`, then reload. NF writes then go out as DCMD, or NCMD for node metrics. They are confirmed by the echoed value (`confirm: echo`, 10 s).

---

## 7. Troubleshooting

### 7.1 Connection stages (`test-connection`, `status.connections[].reason`)

| Stage / symptom | Typical detail | What to do |
|---|---|---|
| `dns` fails | `Host name not found (DNS lookup failed)` | Wrong host, or the site has no DNS for it. Try the IP, or check the site's resolver. |
| `tcp` fails | `Connection refused…` / `Connection timed out (host unreachable or port filtered)` | Wrong port, the broker is down, or a site firewall blocks outbound traffic on 8883/443. |
| `tls` fails | `self-signed certificate` / `issuing CA is unknown` | Put the broker CA in `tls.ca` (a `secretRef` to a PEM file). |
| `tls` fails | `does not match the host name (hostname mismatch)` | Use the name on the certificate, or set `tls.servername` (SNI). |
| `tls` fails | `The port does not speak TLS` | Use `transport: tcp`, or the TLS port. |
| `tls` fails | `requires a client certificate (mutual TLS)` / `rejected our client certificate` | Add `tls.cert` and `tls.key`, or use the certificate the broker trusts. |
| `connack` fails | see §7.2 | Credentials, client id, protocol version. |
| `suback` fails | `subscribe to 'nf-mqtt-bridge/test/…' refused` | The ACL does not allow the test topic. This is not necessarily a problem for the real topics (§3.3). |
| `echo` fails | `published … but the message did not come back` | The publish is not authorized, or the broker drops it. Check the ACL. |
| `status` state `auth_failed` | CONNACK 4/5, 0x86/0x87 | The engine waits `reconnect.authFailureDelayMs` (default 60 s) between attempts. Fix the credentials, then `reload`. |
| `status` state `reconnecting` that never ends | | Run `test-connection`, and read `lastError`. |
| Kicked repeatedly | `Session taken over` (0x8E) | Two clients use the same client id. Another site, a `test-connection`, or two profiles share it. |

### 7.2 CONNACK codes

| MQTT 3.1.1 | MQTT 5 | Meaning → fix |
|---|---|---|
| 1 | 0x84 | Unsupported protocol version → change `protocolVersion` (IoT Hub and ClearBlade are 3.1.1 only). |
| 2 | 0x85 | Client id rejected → the format is wrong, or the id is not allowed. AWS needs a policy that allows `iot:Connect` for this client id. |
| 3 | 0x88 | Server unavailable → retry later. |
| 4 | 0x86 | Bad username or password → check the secret. Secrets are trimmed, but stray quotes are kept. |
| 5 | 0x87 | Not authorized → wrong credentials, certificate or policy. On cloud providers, check the device or thing policy. |
| — | 0x8A / 0x8C | Banned / bad authentication method (Event Grid JWT modes need MQTT 5). |
| — | 0x95 / 0x97 | Packet too large / quota exceeded → reduce paging `maxBytes`. The provider limits are in `docs/providers.md`. |

### 7.3 Template and route errors at runtime

These show up in `status.integrations[].error`, in `messages[].error`, in `preview.errors`, and in the engine logs.

| Error | Where | Fix |
|---|---|---|
| `E_TEMPLATE … (in {{ … }})` with a path like `roles.edge.outbound[0].payload…` | compile | Syntax (§5.9). |
| `Attempted to invoke a non-function` | render | A misspelled function name. |
| `topic '…' contains a wildcard` / `E_TOPIC_POLICY` | publish | A rendered topic contained `+`/`#`, or broke a provider topic rule (AWS ≤ 7 slashes and no `$` prefix, IoT Hub fixed topics, ClearBlade `/devices/{id}/…`). |
| `E_PAYLOAD_TOO_LARGE` | publish | Over the provider's limit. Add `paging: {maxBytes: …}` to the route. |
| `connection violates protocol constraints: …` (`E_CONSTRAINT`) | start | Change the profile (version, QoS, retain) or the provider. |
| `unknown connection X` / `protocol 'X' not found` | reload | Wrong id, or the protocol is an example that was never imported (§3.8). |
| `protocol 'X@1.1.0' is invalid: …` | reload | An imported version is broken. Pin `protocol.version` to a good version, or fix and re-import. |
| `clientId '…' has unresolved placeholders` | reload / test | Use `{{ conn.id }}` or a literal (§3.2). |
| `unknown write target <device>/<name>` | inbound write | The name does not match any exported point of that device. Compare it with `preview` output (`externalName`), and check that the point is inside `select`. |
| `write not allowed by policy` / `writes are disabled by policy` / `integration is read-only` | inbound write | Policy or kill switch: working as intended (§4.6). |
| `behavior 'X' is not available: lib/behaviors/X.js is missing` | start | The app checkout is incomplete or too old. Upgrade the app. |

### 7.4 No data

- **Edge, nothing published:**
  1. `preview {integration}` shows no groups → the `select` query matches no points. Try the same query with the MCP `search_points` tool, or `GET /api/v1/point/query`. Check the `layer`: `model` for equipment attributes, `hpl:bacnet:1` and similar for protocol attributes.
  2. Points exist, but there is no `device` → `export.device` renders empty for them, and points without a device are not exported. Look at `validate {integration}` warnings and `status` exporter issues.
  3. Collisions → `withhold` suppresses duplicate names (`status` → `collisions`).
  4. New points do not appear → the exporter snapshots at start. Run `reload`.
  5. The protocol has no `scheduler` → there are no publishes on connect, and the first interval comes after `intervalMs` (default 60 s).
  6. `enabledOutbound: false`, or `validate: drop` with invalid payloads (`messages[].status`).
- **Host, nothing ingested:**
  1. `status.connections[].received` stays at 0 → wrong topic or group, or the broker ACL denies the subscription. Check `subscriptions` in `status`, and try `preview {inbound}` with a real message.
  2. `received` grows but no points appear → no route matches (`messages[]` shows `status`), a `when` filter excludes the messages, or the payload does not decode (wrong codec, gzip). Use `preview {inbound}` with the real payload.
  3. `readOnly: true` on a host → it has no subscriptions. Remove it (§3.4).
  4. Sparkplug: points appear only after a BIRTH. The host requests rebirths, but an edge node that ignores NCMD rebirth must be restarted.

### 7.5 Writes not arriving

- **NF → MQTT (host role):** NF writes to ingested points go: command service → the layer `mqtt` driver → `http://127.0.0.1:47071/driver/write` → the integration's `writes:` block.
  1. The point must be on layer `mqtt` with `hplDriver: "mqtt"` and an `integration` attribute, and the point must be writable.
  2. The engine must be listening on **port 47071**, and `app.json` `layer.driver.url` must use the same port as the `adminPort` option.
     - If someone changed `adminPort`, NF still calls 47071. Set it back.
     - If someone patched the layer, the driver URL is gone. Reinstall or upgrade the app to restore `app.json`.
  3. The integration must be `running`, and not `readOnly`. Otherwise the driver answers `integration is read-only` or `no running MQTT integration owns point …`. NF shows that error on the command.
  4. Read `messages[]` for the publish, and `audit` for confirmations. `confirm: echo` fails after 10 s if the device never echoes the value.
- **MQTT → NF (edge role):**
  1. The message must match an inbound route. Check with `preview {inbound}`.
  2. The target must resolve (`unknown write target`).
  3. The policy must allow the write.
  4. The command must exist. See `status` → writeback contexts, and the commands named `mqtt:<integration>:<device>` (or the protocol's `contextName`) in NF's command list.
  5. A write at a priority below an operator override does not reach the device. That is the command service working as intended.
- **The admin hook fails for every protocol action** with `unknown behavior 'x'`: one file in `local/protocols/` names a behavior that does not exist. `validate`/`import-protocol` accept such a file, but it breaks protocol loading. Delete or fix the file (`delete_file /local/protocols/<file>`), then `reload`.

---

## 8. Reference

- Protocol format: `docs/protocol-format.md`. Schema: `protocols/schema/protocol.schema.json`.
- Templates: `docs/templates.md`. Behaviors: `docs/behaviors.md`. Providers: `docs/providers.md`.
- Config files, the admin contract and verified platform facts: `docs/internals.md`.
- Connection profile schema: `lib/connection/profile.schema.json`.
- Bundled protocols: `protocols/README.md`.
