# Protocol definitions

A protocol definition describes *how* to exchange data over MQTT: topics, codecs, payload templates, behaviors, parameters, validation rules and fixtures. The format (`apiVersion: nf.mqtt/v1`, `kind: ProtocolDefinition`) is specified in `docs/protocol-format.md`. The template language is in `docs/templates.md`.

## What is bundled

The engine loads these directly. They are available on every site.

| File | id | Roles | Content |
|---|---|---|---|
| `sparkplug-b.yaml` | `sparkplug-b` | host, edge | Sparkplug B 3.0, spec-correct. Host: births, aliases, seq, rebirth requests, death → stale, STATE, NF writes → NCMD/DCMD. Edge: NBIRTH/DBIRTH, DDATA by exception, NDEATH as the Will, DCMD → command service. Host point uuids match NF's sparkplug-consumer. |
| `sparkplug-b-nf-legacy.yaml` | `sparkplug-b-nf-legacy` | host, edge | `extends: sparkplug-b`, with the wire format of NF's built-in Sparkplug service (gzip protobuf, uuid metric names, NF node metrics). |
| `udmi.yaml` | `udmi` | host, edge | UDMI 1.5.2. Edge: a gateway for modeled equipment (pointset, state, events/system, config with rates, selection and writeback). Host: a backend (ingest pointset and state; NF writes → `set_value` in retained config documents, confirmed by `value_state`). Compatible with NF's `src/udmi` naming and uuids. |

## Examples (`examples/`)

These are part of the library (`list-protocols` shows them with `source: example`), so integrations can use them by id. They are also starting points: to change one, export it, give it a new id (or version), and import your copy (UI → Protocols → Import, or `admin import-protocol`, `AGENTS.md` §3.8). The import writes it to `local/protocols/`.

**Writing a new protocol:** follow [`AGENTS.md`](AGENTS.md) in this folder (the workflow from a customer spec, a complete example, recipes, fixtures, pitfalls). It is written for AI agents and works just as well for people.

| File | id | Content |
|---|---|---|
| `examples/udmi-electracom.yaml` | `udmi-electracom` | `extends: udmi`. Electracom topics `{site}/{system}/{floor}/{device}/…`, config writes in `value`, local-offset timestamps, a metadata document with DBO units, TTL relinquish. |
| `examples/ms-sdlt.yaml` | `ms-sdlt` | Microsoft DMCE SDLT, read-only. Payload shapes a–d, numbers only, heartbeat ≤ 60 s with `IsIntegrity`, pinned and sanitised tag names, MQTT 3.1.1, QoS ≥ 1. |
| `examples/generic-json.yaml` | `generic-json` | Edge: one topic per point, `{value, ts, units, quality}`, commands on `…/set`. Host: arbitrary JSON telemetry by topic pattern and JSONata paths. |
| `examples/minimal.yaml` | `minimal` | The smallest valid definition: one edge route, one host route, two fixtures. |

### Templates (SOW template library)

Ready-made edge protocols for common building and plant data. Use one as it is, or export it, change the id, and import your own variant. Each has parameters for its topic levels and options, and fixtures for every route.

| File | id | Content |
|---|---|---|
| `examples/smart-building.yaml` | `smart-building` | One message per device on `{prefix}/{site}/{device}/telemetry`: a map of points with `value`, `units` (symbol/DBO/UDMI/BACnet) and `quality`. ISO or epoch timestamps. |
| `examples/energy-meter.yaml` | `energy-meter` | One message per meter on `{prefix}/{site}/{device}` on a fixed interval: `readings: [{name, value, unit}]`, values rounded to `decimals`, non-numeric values left out, epoch-ms timestamp. |
| `examples/hvac.yaml` | `hvac` | One pointset per device on `{site}/{system}/{device}/events/pointset` (`present_value`, DBO units, site time zone). Setpoint writes from `{site}/{system}/{device}/config` (`{points: {<name>: {value}}}`), released after `relinquish_after`, yield to local changes, `commands_enabled` kill switch. |
| `examples/lighting-control.yaml` | `lighting-control` | One retained topic per light or zone `{prefix}/{site}/{device}/{point}`: `{state: 1\|0 or a dimming level, ts}`. Commands on `…/set` with `1`, `0`, `true`, `"on"`, `75` or `{"state": …}`. |
| `examples/industrial-equipment.yaml` | `industrial-equipment` | One message per machine on `{prefix}/{line}/{device}/data`: `metrics: [{name, value, timestamp, quality: GOOD\|BAD}]`, change of value with deadband and rate limit, heartbeat. |
| `examples/environmental-sensor.yaml` | `environmental-sensor` | Room sensors on `{prefix}/{site}/{floor}/{device}`: `location: {site, floor, room}` from the asset table, `measurements: {<name>: {value, unit}}` with DBO units, values rounded. |

Topic levels such as `site`, `floor` and `line` come from the integration's asset table (`mapping.assets[]` columns) when present, else from the parameter of the same name.

## Schemas (`schema/`)

- `schema/protocol.schema.json`: the JSON Schema (draft 2020-12) of a definition. `npm run validate`, the admin `validate` action and the UI all use it.
- `schema/udmi/1.5.2/`: the upstream UDMI schemas, vendored for `json_schema` validation rules (`schema: "udmi/1.5.2/events_pointset.json"`). Paths in `json_schema` rules resolve under `protocols/schema/`.

## Adding a protocol

**To this repository**, as a bundled protocol or an example:

1. Write `protocols/<id>.yaml`, or `protocols/examples/<id>.yaml`. Start from the closest protocol. Use `extends: <id>` for variants.
2. Write fixtures from the spec's examples first, then the routes (`AGENTS.md` §5.1).
3. `npx nf-mqtt-bridge validate protocols/<id>.yaml` and `npx nf-mqtt-bridge fixtures protocols/<id>.yaml`.
4. `npm test`. The conformance suite (`test/conformance/protocols.test.js`) picks the file up automatically.

**On a site**, without a release: `admin import-protocol {content, filename}`. It validates, then writes `local/protocols/<id>-<version>.yaml`. Then run `admin reload`. Local protocols survive app upgrades. When the same id and version exist both locally and bundled, the local one wins.

## The fixture requirement

Fixtures are executable examples (`docs/protocol-format.md` §11).

- **Every bundled protocol must have fixtures that cover every route.** That means every `host.inbound` route, the `host.writes` block, every `edge.outbound` route and every `edge.inbound` route. All of them must pass.
- The conformance suite fails a bundled protocol that has an uncovered route, and only warns for examples.
- What counts as covering a route:
  - a fixture that names it in `route`;
  - an inbound fixture whose topic matches the route's pattern;
  - an outbound fixture without `route`, which covers the role's first outbound route;
  - `driverWrites`, which cover `host.writes`.
- Fixtures cannot seed exported points. An edge inbound **write** fixture therefore expects `errors: ["unknown write target <device>/<name>"]`, plus `matched: [<route>]`. Test the resolved write with `preview` against a real integration.
- Imported protocols are not required to have fixtures, but without them `validate` proves very little. Write them.
