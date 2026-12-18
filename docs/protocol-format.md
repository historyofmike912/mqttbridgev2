# Protocol Definition Format (`nf.mqtt/v1`)

This document is **normative**. The JSON Schema `protocols/schema/protocol.schema.json`, the loader (`lib/protocol`), the template engine (`lib/template`), the UI and `AGENTS.md` all implement this spec. When they disagree with this file, they are wrong.

A protocol definition describes *how* to exchange data over MQTT: topics, codecs, payload shapes, and stateful behaviors. It does not describe *where* to connect (a **connection profile** does that) or *which* NF points to use (an **integration** does that). See `docs/internals.md` for those two shapes.

Definitions are YAML or JSON. Bundled definitions live in `protocols/`. Imported ones live in `local/protocols/`.

---

## 1. Top level

```yaml
apiVersion: nf.mqtt/v1          # required, exact
kind: ProtocolDefinition        # required, exact
metadata:
  id: udmi                      # required, ^[a-z0-9][a-z0-9-]*$ ; unique in the registry
  name: "UDMI 1.5"              # required
  version: 1.0.0                # required, semver
  description: "..."
  homepage: https://...
  tags: [udmi, google]
extends: null                   # optional: id of another definition (see §9)
parameters: []                  # §2
connection: {}                  # §3
codecs: {}                      # §4
functions: {}                   # §5.4
writePolicy: {}                 # default write policy, §8
roles:                          # at least one of host / edge
  host: {}                      # §6
  edge: {}                      # §7
validation: []                  # §10
fixtures: []                    # §11
```

**Roles:**
- **`host`** ingests: it subscribes to remote devices and creates and updates NF points. NF writes to those points are published as commands.
- **`edge`** exports: it publishes selected NF points. Inbound commands become NF writes through the command service.

An integration picks exactly one role of one protocol.

---

## 2. Parameters

Parameters are user inputs. The UI renders them as form fields, and templates read them as `params.<name>`.

```yaml
parameters:
  - name: group_id                # ^[a-z_][a-z0-9_]*$
    type: string                  # string | integer | number | boolean | duration | enum | string[] | json
    label: "Group ID"
    description: "Sparkplug group"
    default: "NF"
    required: true
    enum: [a, b]                  # for type: enum
    pattern: "^[A-Za-z0-9_-]+$"   # for string
    minimum: 1
    maximum: 3600                 # for integer/number
    roles: [edge]                 # only shown/used for these roles (default: all)
    advanced: false               # hidden behind "advanced" in the UI
```

`duration` values are strings such as `500ms`, `30s`, `5m`, `1h`, or numbers of seconds. Templates receive durations as **milliseconds** (a number).

---

## 3. Connection constraints

These are checked against the integration's connection profile. The UI enforces them, and the engine refuses to start an integration that violates them.

```yaml
connection:
  protocolVersions: ["3.1.1", "5"]   # allowed MQTT versions
  minQos: 0
  maxQos: 2
  retain: allowed                    # allowed | forbidden
  providers: [generic, aws-iot, azure-event-grid, clearblade, hivemq, emqx]   # omit = any
```

---

## 4. Codecs

A codec turns MQTT payload bytes into a **canonical message tree**, a plain JSON-like value, and back again.

```yaml
codecs:
  j:   {type: json, numbers: native, nan: drop}       # nan: drop | null | error
  t:   {type: text, encoding: utf8}                   # tree = string
  raw: {type: raw}                                    # tree = {base64: "..."}
  spb: {type: sparkplug_b, compression: none}         # none | gzip | auto(decode only)
  spbj: {type: sparkplug_b, format: json}             # protojson form (NF legacy "json")
  spbp: {type: sparkplug_b, compression: "{{ params.compression }}"}   # options may be {{ }} over params
```

Codec option values (not `type`) may be a single `{{ }}` expression over `params` / `integration`; it is rendered once when the integration starts.

Every route names a codec by key. The default is `json` when the definition has only one codec.

The `sparkplug_b` canonical tree looks like this:

```json
{"timestamp": 1728400000000, "seq": 3, "uuid": null, "body": null,
 "metrics": [{"name": "AHU-1/SAT", "alias": 11, "timestamp": 1728400000000,
              "datatype": 9, "datatype_name": "Float", "value": 13.2,
              "is_null": false, "is_historical": false, "is_transient": false,
              "properties": {"engUnit": "°C"}}]}
```

- **Decoding:** `value` is typed according to the datatype. Int64 and UInt64 become a JS number when they are safe integers and a decimal string otherwise. DateTime becomes ms. Bytes become base64.
- **Encoding:** a missing `datatype` is inferred from the JS value: boolean → Boolean(11), integer → Int64(4), other number → Double(10), string → String(12), `null` → `is_null`. `datatype` may be given as a code or a name.

---

## 5. Templates and expressions

### 5.1 Interpolation

Any string value in a template position may contain `{{ <expr> }}`. `<expr>` is a **JSONata** expression evaluated against the current context (§5.3).

- A string that is **exactly one** `{{ … }}` (surrounding whitespace allowed) evaluates to the expression's **typed** result. `"{{ v.value }}"` yields `13.2`, not `"13.2"`.
- A string that mixes literal text with `{{ … }}` produces a string. Each expression result is stringified: `null` and `undefined` become `""`, and objects become JSON.
- A string with no `{{` is a literal.
- An expression that evaluates to `undefined`, meaning a missing path, yields `undefined`. In an object, an `undefined` value **omits the key**. To emit JSON `null`, use the expression `null`.

Fields this spec marks as *expression* (`when`, `foreach.path`, `key`, `select`) also take a `{{ }}` string. Raw JSONata without braces is **not** accepted anywhere, so there is a single rule.

### 5.2 Structured payload templates

A payload template is any JSON/YAML value. It is rendered recursively according to §5.1, plus these directives:

| Directive | Where | Meaning |
|---|---|---|
| `$each: "{{expr}}"`, `$as: name` | object **inside an array** | Expands to one element per item of `expr`, which must be an array. The rest of the object, minus `$`-keys, is the element template, rendered with `name` bound to the item (default `item`) and `$index` bound to its index. If the object has a `$value` key, `$value` is the element template instead, which allows non-object elements. |
| `$eachMap: "{{expr}}"`, `$as`, `$key: "{{…}}"`, `$value: <tpl>` | object value | Produces an object with one entry per item of `expr`. If `expr` is an object, its entries are iterated with `$as` bound to `{key, value}`. |
| `$if: "{{expr}}"` | any object | If falsy, the object is omitted: removed from the array, or its key removed from the parent. |
| `$omit` | value | The literal string `"$omit"` (or an expression result of `"$omit"`) removes the key or element. |
| `$delete` | value, in document patches only | Removes the key from the target document (UDMI config `set_value` relinquish). |
| `$merge: [<tpl>, <tpl>, …]` | object | Deep-merges the rendered parts left to right. |
| `$expr: "jsonata"` | whole template | Escape hatch. The entire payload is the result of this raw JSONata expression (no braces). |

Keys may be templates too: `"{{ p.externalName }}": {present_value: "{{ p.value }}"}`.

### 5.3 Context variables

Each route lists which variables it binds. These are always present:

| Name | Type | Description |
|---|---|---|
| `params` | object | Parameter values, with defaults applied |
| `integration` | object | `{id, name, role}` |
| `conn` | object | `{id, clientId, provider}` |
| `now` | number | Render time in epoch **ms** |
| `session` | object | `{started: ms, epoch: number}` (epoch is maintained by `session_death`) |

Inbound routes add:

| Name | Description |
|---|---|
| `t` | Topic captures, `{name: string}` |
| `topic` | The full topic string |
| `msg` | The decoded canonical message tree |
| `props` | MQTT 5 properties (`userProperties`, `contentType`, …) or `{}` |
| `<as>` | The current `foreach` item. With `as: [k, v]`, the names are bound to key and value. |

Outbound routes add:

| Name | Description |
|---|---|
| `points` | Array of **PointView** in this message's group (§7.2) |
| `group` | `{key, device, asset}`: the grouping key, the device id, and the asset row when mapped |
| `trigger` | `interval` \| `cov` \| `heartbeat` \| `birth` \| `death` \| `event` \| `write` |
| `partial` | `true` when only changed points are included |
| `event` | Payload of the event that fired the route, when triggered by an event |

Behaviors add variables of their own (see `docs/behaviors.md`), for example `seq`, `alias`, `config`, `writeback` and `host`.

### 5.4 Function library

These functions are always registered (JSONata `$name(...)`):

| Function | Description |
|---|---|
| `$ts(ms, opts?)` | ISO-8601. opts: `{zone: "Z" \| "+01:00" \| "local" \| IANA name, digits: 0..6}`. Default `Z`, 3 digits. |
| `$epoch(ms, unit?)` | Unit `"s"` or `"ms"` (default ms) |
| `$parseTime(any)` | ISO or epoch (s or ms, auto-detected) → ms |
| `$pad(n, width, char?)` | Left-pad, default char `"0"` |
| `$sanitize(s, chars, repl?)` | Replace any of `chars` with `repl` (default `"_"`) |
| `$slug(s)`, `$snake(s)`, `$camel(s)` | Case and format transforms |
| `$lower(s)`, `$upper(s)`, `$trim(s)` | Aliases for JSONata built-ins, kept for readability |
| `$uuid5(namespace, name)` | RFC 4122 v5 |
| `$md5uuid(namespace, name)` | UUID v3 (MD5). Matches the existing NF services' derivation |
| `$bool01(v, polarity?)` | Truthy → 1, else 0. Polarity `"normal"` (default) or `"inverted"` |
| `$num(v, default?)` | Coerce to a number. Non-numeric gives `default`, which is `undefined` when not given |
| `$round(n, digits)` | Round to `digits` places |
| `$units(nfUnits, vocabulary)` | Vocabulary: `"udmi"` (Title-Hyphen BACnet names) \| `"dbo"` \| `"symbol"` \| `"bacnet"` (enum number) |
| `$unitsFrom(s, vocabulary)` | Inverse of `$units`; returns the NF units enum name |
| `$attr(point, name)` | Point attribute lookup across layers (`"model.equipRef"` addresses the model layer) |
| `$coalesce(a, b, …)` | First argument that is not undefined, null or empty |
| `$enumIndex(point, label)` | Enum label → index |
| `$enumLabel(point, index)` | Enum index → label |

A definition's own `functions:` block declares macros:

```yaml
functions:
  topic:                                # call as $topic(dev, suffix)
    params: [dev, suffix]
    body: "$replace($replace(params.prefix, '{registry}', params.registry_id), '{device}', dev) & '/' & suffix"
```

The body is raw JSONata (this is the only place raw JSONata appears besides `$expr`). It is evaluated with the parameters bound as `$dev`, `$suffix` **and** as plain names (`dev`, `suffix`). The full route context is also visible.

### 5.5 Topic templates and patterns

There are two kinds of topic strings.

**Publish topics** are rendered strings. They support `{{ expr }}` interpolation and nothing else. After rendering, a publish topic must not contain `+` or `#`.

**Inbound patterns** are matched against received topics. Each `/`-separated segment is one of:

| Segment | Matches | Binds |
|---|---|---|
| literal (`spBv1.0`) | exactly that text | n/a |
| `{name}` | one level | `t.name` |
| `{name:A\|B\|C}` | one level, from the listed values | `t.name` |
| `{name?}` | one level, or nothing; only allowed as the **last** segment(s) | `t.name` = `""` when absent |
| `{name...}` | the remaining levels (≥0); last segment only | `t.name` = the remaining levels joined by `/` |
| `{{ expr }}` | rendered from `params` once at start, then treated as a literal | n/a |

A leading `/` is significant: it is an empty first level, as in UDMI `/r/{registry}/d/{device}/state`.

- The engine derives the MQTT subscription from each pattern: `{x}` → `+`; `{x?}`, `{x...}` and a trailing optional → `#`. Identical filters are deduplicated, and a filter covered by a broader one is dropped.
- A route may set `subscribe:` explicitly instead.
- A route's `topic` may also be a **list** of patterns. The first pattern that matches wins, and each pattern adds its own subscription filter. Use it when one route must accept topics of different depths, for example when the published topic drops empty middle levels (Electracom: `{site}/{system}/{floor}/{device}/config`, `{l1}/{l2}/{device}/config`, …). Capture names may differ between the patterns; pair the list with a `when` that checks the exact topic if a shallow pattern could match foreign messages.
- When several routes match one message, **all** matching routes run, in definition order, unless a route sets `final: true`.

---

## 6. Role `host` (ingest)

```yaml
roles:
  host:
    behaviors: {sequence: {...}, alias_table: {...}}   # docs/behaviors.md
    identity:
      layer: "hpl:sparkplug:{{ integration.id }}"       # layer created/used for ingested points
      uuid: {namespace: "f47ac10b-58cc-4372-a567-0e02b2c3d479", key: "{{ ... }}", algorithm: md5}   # md5 | sha1(v5)
    subscribe:                                          # optional explicit list
      - {topic: "spBv1.0/{{ params.group_id }}/#", qos: 0}
    inbound: [ <InboundRoute> ]
    writes: <OutboundWrite>                             # optional
```

### 6.1 InboundRoute

```yaml
- name: data                    # required, unique within role
  topic: "{ns}/{group}/{type:NDATA|DDATA}/{node}/{device?}"
  codec: spb
  kind: data                    # data | metadata | death | command | write | config | ack | event | ignore ; or a list
  when: "{{ t.node != 'x' }}"   # optional filter
  final: false
  foreach:                      # optional; without it the route body runs once per message
    path: "{{ msg.metrics }}"   # array → one iteration per element; object + as:[k,v] → per entry
    as: m                       # or [k, v]
    where: "{{ m.name != 'bdSeq' }}"
  point: <PointMapping>         # for kind data/metadata
  write: <InboundWrite>         # for kind write (edge role)
  event: {name: rebirth, data: "{{ … }}"}   # for kind event/command: emits a behavior event
  capture: {state_etag: "{{ msg.pointset.state_etag }}"}   # store per-device values (behaviors/templates read `captured`)
  fullDocument: true            # messages are full desired-state documents (writeback relinquish: onAbsent)
  knownDevicesOnly: true        # edge: ignore {device} values this integration does not export
```

An integration with `readOnly: true` neither subscribes to nor runs routes of kind `write`, `config` or `command`.

**`knownDevicesOnly`** (edge). A wildcard subscription such as `{site}/{system}/{floor}/{device}/config` also receives other sites' messages on a shared broker, and strangers' on a public one. With `knownDevicesOnly: true`, a message whose `{device}` capture is not a device the integration exports is ignored before any behavior runs (message log status `ignored`, `E_UNKNOWN_DEVICE` in a dry-run). For a known device, `group` (`key`, `device`, `asset`) and `points` are set in the context before `when` is evaluated, so `when` can require the exact topic the device publishes under: `udmi-electracom` uses `when: "{{ topic = $etopic('config') }}"`, which checks site, system, floor and case as well.

### 6.2 PointMapping

```yaml
point:
  key: "{{ t.group & '/' & t.node & '/' & t.device & '/' & m.name }}"   # identity key → uuid via identity.uuid
  name: "{{ t.node & '/' & t.device & '/' & m.name }}"
  parent: "{{ t.device }}"          # display grouping (parent_name)
  attrs: {sparkplug_group: "{{ t.group }}", "*": "{{ m.properties }}"}   # "*" spreads an object; values stringified
  units: "{{ $unitsFrom(m.properties.engUnit, 'symbol') }}"
  writable: "{{ m.properties.readOnly != true }}"
  enum: "{{ … }}"                   # optional array of labels
  value: "{{ m.value }}"            # undefined ⇒ metadata only (no data write)
  timestamp: "{{ m.timestamp ? m.timestamp : msg.timestamp }}"   # ms or ISO
  quality: "{{ … }}"                # optional 0/1 or error string → NF error on the point
  historical: "{{ m.is_historical }}"
  membership: replace               # replace | merge, or one {{ }} expression giving either (default merge)
```

- **Point creation:** a point is created the first time its key is seen. Metadata changes cause an update, and the point's uuid is stable.
- **Writes:** values are written with the timestamp given.
- **Kind `metadata` without `value`:** updates attributes only.
- **`membership: replace`:** points this route created for the same entity (topic captures) that a message does not contain are marked stale.
- **Kind `death`:** marks every point under the matched entity stale. The scope is set by the `session_death` behavior.

### 6.3 OutboundWrite (host role: NF write → publish)

```yaml
writes:
  group: "{{ w.point.attrs.edge_node_id & '/' & w.point.attrs.device_id }}"   # batch writes into one message
  topic: "{{ … }}"
  codec: spb
  qos: 0
  payload:
    timestamp: "{{ now }}"
    metrics:
      - $each: "{{ writes }}"
        $as: w
        name: "{{ w.point.attrs.metric_name }}"
        value: "{{ w.value }}"
        is_null: "{{ w.value = null }}"
  document: config           # alternative to topic/payload: patch a `document` behavior doc (UDMI backend)
  patch: { … }               # template patch applied to that document
  confirm: {mode: echo, timeout: 10s}   # none | echo | ack_field (fed by kind: ack routes)
```

Bindings: `writes`, an array of `{point: PointView, value, priority, relinquish: bool, command: {id, name, expiresAt}}`.

---

## 7. Role `edge` (export)

```yaml
roles:
  edge:
    behaviors: {scheduler: {...}, pinned_names: {...}}
    export:
      select: "{{ … }}"           # default NF point query (integration may override); see internals.md
      device: "{{ $coalesce($attr(p, 'device_id'), $attr(p, 'model.equipRef')) }}"   # per point, `p` bound
      name: "{{ $snake(p.name) }}"                     # external point name, per point
      group: device               # device | integration | point | site | "{{ expr }}"
      collisions: withhold        # withhold | suffix | error
      pin: true                   # freeze external names (pinned_names behavior)
    outbound: [ <OutboundRoute> ]
    inbound: [ <InboundRoute> ]   # commands/config → kind: write / config / event
```

### 7.1 OutboundRoute

```yaml
- name: pointset
  trigger: [interval, cov, heartbeat]   # interval | cov | heartbeat | birth | death | event:<name> | connect
  group: device                     # overrides export.group
  when: "{{ … }}"
  topic: "{{ … }}"
  codec: j
  qos: 1
  retain: false
  payload: <template>
  paging: {maxItems: 500, maxBytes: 262144}   # splits `points` across messages
  properties: {contentType: application/json, userProperties: {k: "{{…}}"}}   # MQTT 5
```

### 7.2 PointView

This is the object a template sees for each NF point, as `p` or as an element of `points`:

| Field | Description |
|---|---|
| `uuid`, `name`, `layer` | Point identity |
| `attrs` | Merged attributes; keys from other layers are prefixed `layer.` (e.g. `model.equipRef`) |
| `class`, `markers` | From the model layer |
| `units` | NF units enum name (e.g. `DEGREES_CELSIUS`), or `null` |
| `value` | Typed JS value: number, boolean, string, or `null` |
| `ts` | Observed time of `value`, epoch ms |
| `quality` | 1 good, 0 bad (stale, comm failure, fault, out of service, or an error newer than the value) |
| `status` | `{stale, fault, error}` raw flags |
| `writable` | boolean |
| `device` | Device id produced by `export.device` |
| `externalName` | External name produced by `export.name` (pinned if `pin`) |
| `asset` | Asset row from the integration mapping, or `{}` |
| `map` | Point-template row fields from the integration mapping, or `{}`. Arbitrary per-point attributes such as `telemetryType`, `polarity`, `writable`, `priority`. A template's `name` is `p.map.name` only: `export.name` decides the external name, e.g. `{{ $coalesce(p.map.name, $snake(p.name)) }}` |
| `changed` | true if the value changed since the last publish of this route |
| `trigger` | Per-point trigger kind (`cov` / `heartbeat` / `interval`) |
| `historical` | true when replayed by `store_and_forward` |

### 7.3 InboundWrite (edge role: MQTT → NF command)

```yaml
- name: config
  topic: "{prefix...}/config"
  codec: j
  kind: [config, write]
  foreach: {path: "{{ msg.pointset.points }}", as: [k, pc]}
  write:
    target: "{{ k }}"                       # external name → point, resolved within the device from topic captures
    device: "{{ t.device }}"
    value: "{{ pc.value }}"                 # undefined ⇒ no write for this item
    relinquish: "{{ pc.value = null }}"
    lifetime: "{{ msg.pointset.set_value_expiry }}"   # optional: ms, ISO expiry or duration; `expiresAt` is an alias
    # point: "{{ … }}"                     # alternatively the NF point uuid, instead of target/device
```

Writes are handed to the `writeback` behavior, which applies the write policy (§8). Without that behavior, the engine applies the policy directly.

---

## 8. Write policy

**All writes go through the NF command service.** The write policy decides how they interact with other commands and overrides. It is set at protocol level (`writePolicy:`), at integration level, and per point in the mapping (`map.writePolicy`). The most specific level wins, and objects are merged key by key.

```yaml
writePolicy:
  enabled: true                 # kill switch
  allow: "{{ p.writable }}"     # per-point allow expression
  priority: 10                  # command service system_priority
  context: device               # integration | device | point | message
  contextName: "mqtt:{{ integration.id }}:{{ group.device }}"
  lifetime: none                # none | duration | "{{ expr }}" (ms or ISO time)
  extendOnWrite: true
  onConflict: yield             # yield (cancel_on_conflict) | hold
  onLocalOverride: yield        # yield | hold | reassert
  reassertAfter: 0s
  overrideDetect: [command]     # what is a local override: command (another NF command) and/or value (changed outside NF)
  overrideAfter: 60s            # value: how long the value must differ from ours
  overrideTolerance: 0          # value: absolute difference still treated as ours (numeric points)
  onError: keep                 # keep | cancel
  relinquish: onNull            # onNull | onAbsent | never   (may list several)
  onDisconnect: keep            # keep | release | "release_after:5m"
  dedupe: true
  confirm: command_reply        # none | command_reply | "point_error_window:6s" | "echo:10s"
```

`docs/internals.md` §Write policy maps each option to command-service calls.

---

## 9. `extends`

`extends: <id>` loads the base definition and deep-merges this one over it:
- objects merge key by key;
- scalars replace;
- **arrays of objects that all have `name`** merge by `name`: a matching element is deep-merged, a new one is appended, and an element with `$remove: true` is removed;
- other arrays replace.

`metadata` is never inherited, except that `metadata.extends` records the chain. A `$replace: true` key on an object replaces that object instead of merging it. Cycles are an error.

Integrations can apply the same merge through their `overrides` field, which customizes a protocol without forking it.

---

## 10. Validation rules

These run on every rendered outbound payload in preview, in fixtures, and optionally at runtime (`validate: warn|drop|off` in the integration).

```yaml
validation:
  - {rule: json_schema, schema: "udmi/1.5.2/events_pointset.json", routes: [pointset]}
  - {rule: forbidden_chars, path: "$..Datapoint", chars: " ?=\",\n\r"}
  - {rule: unique, path: "$..Datapoint", scope: integration}      # message | device | integration
  - {rule: numeric, path: "$..Value"}
  - {rule: enum, path: "$..TelemetryType", values: [Electrical, Mechanical]}
  - {rule: timestamp, path: "$..EventTime", format: iso_utc, digits: [3, 4]}
  - {rule: max_bytes, value: 262144}
  - {rule: expr, expr: "{{ … }}", message: "…"}                     # custom; truthy = pass
```

`path` uses JSONPath-lite: `$.a.b`, `$..key` (recursive), and `[*]`.

`json_schema.schema` paths resolve under `protocols/schema/`.

---

## 11. Fixtures

Fixtures are executable examples. The conformance test suite, the `admin validate` action and the UI "Try it" panel all run them. **Every bundled protocol must have fixtures covering every route.**

```yaml
fixtures:
  - name: ddata-basic
    role: host
    route: data                     # optional; otherwise all matching routes run
    given:                          # optional behavior state before the message
      alias_table: {"G/N": {"11": "AHU-1/SAT"}}
    inbound:
      topic: spBv1.0/G/DDATA/N/D
      payload: {timestamp: 1, seq: 4, metrics: [{alias: 11, datatype: 9, value: 13.4}]}   # tree; encoded with the route codec
      # or payload_b64: "..."  (raw bytes)
    expect:
      points: [{key: "G/N/D/AHU-1/SAT", value: 13.4}]   # subset match
      writes: []
      publishes: []
      errors: []
  - name: pointset-render
    role: edge
    route: pointset
    params: {registry_id: ZZ-TEST}
    context:                        # synthetic points for the group
      group: {device: AHU-1}
      points: [{uuid: "…", externalName: supply_air_temperature_sensor, value: 13.4, ts: 1728400000000, units: DEGREES_CELSIUS}]
      now: 1728400000000
    expect:
      topic: /r/ZZ-TEST/d/AHU-1/events/pointset
      payload: {version: "1.5.2", points: {supply_air_temperature_sensor: {present_value: 13.4}}}   # subset match
      valid: true                   # passes validation rules
```

- `expect` uses **subset matching**: every key given must match, and extra keys are allowed. Use `exact: true` for an exact match.
- Numbers compare with a 1e-9 tolerance.
- An explicitly empty array means "none": `writes: []`, `publishes: []`, and `matched: []` (no inbound route matched; without it, a fixture whose inbound matches nothing fails).
- **Host write fixtures:** `driverWrites: [{point: {uuid, name, attrs}, value, priority?}]` are delivered as NF command-service writes first; an `inbound` in the same fixture is fed afterwards (e.g. the device's echo or ack); then `advance: <duration>` moves the fixture clock, and pending writes settle (a confirm timeout becomes an entry in `writeErrors`, asserted with `expect.writeErrors`; it is not a route error).
- **Edge fixtures with inbound writes:** `given.points` (PointView subsets: `uuid`, `name`, `device`, `externalName`, `writable`, `value`, `attrs`) seeds the exported points so write targets resolve. For host fixtures `given.points` stays behavior/router state.
