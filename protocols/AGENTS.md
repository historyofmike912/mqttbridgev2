# AGENTS.md: writing MQTT protocols (YAML)

This file is for AI agents (and people) who **write or change a protocol definition**: the YAML file that says what MQTT topics and payloads MQTT Bridge publishes and accepts. A typical task is "here is the customer's MQTT spec, make NF talk it".

- Configuring a site (connections, integrations, mappings, enabling) is in [`../AGENTS.md`](../AGENTS.md).
- The normative format is [`../docs/protocol-format.md`](../docs/protocol-format.md); the template language is [`../docs/templates.md`](../docs/templates.md); behavior options are in [`../docs/behaviors.md`](../docs/behaviors.md). This file is the practical guide: the workflow, recipes and the mistakes to avoid. When it and the code disagree, the code wins.

---

## 1. Ground rules

1. **Start from the customer's examples.** Every sample topic and payload in the spec becomes a fixture (§6) *before* you write routes. You are done when the fixtures pass, not when the YAML looks right.
2. **Never edit a bundled protocol** (`sparkplug-b`, `sparkplug-b-nf-legacy`, `udmi`) for one customer. Write a new file, usually starting from a template (§3), or `extends:` the closest protocol (§5.9).
3. **One protocol per format, not per site.** Site differences (prefixes, site names, time zones) are parameters; one site's oddity is an integration `overrides` (§5.9).
4. **Every route has a fixture**, inbound command routes included.
5. **No secrets** in protocol files. Credentials belong in connection profiles (`../AGENTS.md` §3.2).
6. **Writes are safe by default:** command routes need the `writeback` behavior, a `writePolicy` with an `allow` that checks `p.writable`, a finite `lifetime`, and a kill-switch parameter (§5.7).

---

## 2. Workflow

1. **Read the spec.** List every message in both directions: topic, payload, when it is sent (interval, on change, on request), and every rule ("numbers only", "timestamps in local time", "names must not contain spaces", "null releases the write").
2. **Pick a starting point** (§3) and copy it to a new file. Set `metadata.id`, `name`, `version: 1.0.0`, `description`, `tags`.
3. **Write the fixtures** from the spec's examples (§6): outbound ones with `context` and `expect.topic` + `expect.payload` (+ `exact: true` when the spec is strict); inbound commands with `inbound`, `given.points` and `expect.writes`.
4. **Write or adjust the routes** (§4, §5) until the fixtures pass.
5. **Encode the spec's rules** as `validation:` rules (§5.10), so a fixture with `valid: true` proves the examples follow them.
6. **Check** (in a checkout of this repo):
   ```sh
   npx nf-mqtt-bridge validate protocols/examples/acme.yaml      # schema + every template compiles
   npx nf-mqtt-bridge fixtures protocols/examples/acme.yaml      # runs the fixtures; exit 1 on failure
   npx nf-mqtt-bridge render protocols/examples/acme.yaml --route telemetry --context ctx.json --params '{"site":"b1"}'
   npx nf-mqtt-bridge render protocols/examples/acme.yaml --inbound msg.json   # {"topic": …, "payload": …}
   ```
   `render --context` takes the same shape as a fixture's `context`. `render --inbound` shows which route matched and the write targets; targets only resolve against real points (a site `preview`) or a fixture's `given.points`.
   Without a checkout, on a site: `admin check-draft {"content": "<the YAML>"}` does all of it in one call and saves nothing. It returns `{ok, valid, errors, warnings, fixtures}`, where errors and warnings have a `line`, each fixture has what it `actual`ly produced, and warnings list routes without a fixture (`../AGENTS.md` §2.3). A person does the same in the UI's **Editor** tab: paste the YAML and the problems, fixture results and output update as they type.
7. **Prove the fixtures test something:** change one expected value, see that fixture fail, change it back.
8. **Hand over:** import it (`admin import-protocol`, or Editor → Save to library in the UI), `admin reload`, then create the integration disabled and `admin preview` it against live points (`../AGENTS.md` §3.4–3.5). New protocols for the repo go in `protocols/examples/`; `npm test` then checks them too.

---

## 3. Starting points

All of these are in the library (bundled, or `source: example`); `list-protocols` shows them.

| The customer wants | Start from |
|---|---|
| A simple JSON message per device: a map of points | `examples/smart-building.yaml` |
| An array of readings, fixed interval, numbers only | `examples/energy-meter.yaml` |
| A UDMI-like pointset per device, plus setpoint writes from a config message (map of points) | `examples/hvac.yaml` |
| One topic per point, retained, plus `…/set` commands (one point per message) | `examples/lighting-control.yaml` |
| Metrics array with per-value time and quality, change of value with deadband, heartbeat | `examples/industrial-equipment.yaml` |
| Nested location object from the asset table, rounding, DBO units | `examples/environmental-sensor.yaml` |
| One topic per point with `{value, ts, units, quality}`; or **ingesting** arbitrary JSON (host role) | `examples/generic-json.yaml` |
| UDMI with project variations | `extends: udmi`; see `examples/udmi-electracom.yaml` |
| A read-only feed with strict naming and numeric rules (heartbeat, pinned names) | `examples/ms-sdlt.yaml` |
| Sparkplug B | Use `sparkplug-b` (or `sparkplug-b-nf-legacy`) as is. Do not hand-roll Sparkplug: it needs the sequence, alias, birth and death behaviors. |
| Something very small to experiment with | `examples/minimal.yaml` |

---

## 4. Anatomy: a complete example

A whole protocol: one message per device, and setpoint writes from a command topic. It validates and its fixtures pass (`test/unit/agents-guide.test.js` checks this block).

```yaml
apiVersion: nf.mqtt/v1
kind: ProtocolDefinition
metadata:
  id: acme-telemetry            # lowercase, digits, dashes; the file is <id>-<version>.yaml once imported
  name: ACME telemetry
  version: 1.0.0                # bump it for every change you import
  description: ACME cloud format. One message per device; setpoints written from …/cmd.
  tags: [acme]

parameters:                     # what the integration can set; templates read params.<name>
  - {name: prefix, type: string, default: acme, pattern: "^[^/+#]+$", required: true}
  - {name: site, type: string, default: site, pattern: "^[^/+#]+$"}
  - {name: full_every, type: duration, default: 5m}
  - {name: commands_enabled, type: boolean, default: true, label: Allow commands from the broker}

codecs:
  j: {type: json, nan: drop}

writePolicy:                    # all broker writes go through the NF command service
  allow: "{{ params.commands_enabled = true and p.writable = true }}"
  lifetime: 30m
  onLocalOverride: yield

roles:
  edge:                         # edge = NF publishes its points (and takes commands)
    behaviors:
      scheduler:
        defaults: {full_every: "{{ params.full_every }}", cov: true}
      writeback: {}
    export:
      device: "{{ $slug($string($coalesce($attr(p, 'device_id'), $attr(p, 'model.equipRef'), 'nf'))) }}"
      name: "{{ $coalesce($lookup(p.map, 'name'), $snake(p.name)) }}"
      group: device
    outbound:
      - name: telemetry
        trigger: [interval, cov]
        topic: "{{ params.prefix }}/{{ $coalesce(group.asset.site, params.site) }}/{{ group.device }}/telemetry"
        codec: j
        qos: 1
        payload:
          ts: "{{ $ts(now) }}"
          device: "{{ group.device }}"
          values:
            $eachMap: "{{ points }}"
            $as: p
            $key: "{{ p.externalName }}"
            $value: {v: "{{ p.value }}", u: "{{ $units(p.units, 'symbol') }}"}
    inbound:
      - name: cmd
        topic: "{{ params.prefix }}/{site}/{device}/cmd"
        codec: j
        kind: write
        foreach: {path: "{{ msg.set }}", as: [k, v]}
        write:
          target: "{{ k }}"
          device: "{{ t.device }}"
          value: "{{ v }}"
          relinquish: "{{ v = null }}"

validation:
  - {rule: max_bytes, value: 262144}

fixtures:
  - name: telemetry
    role: edge
    route: telemetry
    context:
      group: {device: ahu-1, asset: {site: hq}}
      points:
        - {uuid: "00000000-0000-4000-8000-000000000001", externalName: supply_air_temp, value: 13.4, units: DEGREES_CELSIUS}
        - {uuid: "00000000-0000-4000-8000-000000000002", externalName: fan_status, value: true}
      now: 1728400000000
    expect:
      topic: acme/hq/ahu-1/telemetry
      payload:
        ts: "2024-10-08T15:06:40.000Z"
        device: ahu-1
        values:
          supply_air_temp: {v: 13.4, u: "°C"}
          fan_status: {v: true}
      exact: true
      valid: true
  - name: cmd
    role: edge
    route: cmd
    given:
      points:
        - {uuid: "00000000-0000-4000-8000-000000000003", name: SAT SP, device: ahu-1, externalName: sat_sp, writable: true}
    inbound:
      topic: acme/hq/ahu-1/cmd
      payload: {set: {sat_sp: 21.5, unknown_point: 1}}
    expect:
      writes: [{uuid: "00000000-0000-4000-8000-000000000003", value: 21.5}]
      errors: ["unknown write target ahu-1/unknown_point"]
```

How the pieces fit:
- **`export`** runs once per NF point: it decides the point's **device** (`group.device`), its **external name** (`p.externalName`, the name consumers see) and how points are **grouped** into messages (`device`, `point`, `integration`, `site`).
- **`outbound`** routes render one MQTT message per group. Templates see `points` (the group's points), `group` (`device`, `asset`), `params`, `now`.
- **`inbound`** routes match a topic pattern (`{device}` captures one level into `t.device`), decode the payload into `msg`, and turn it into writes. `target` is an external name, resolved within `device`.
- **Behaviors** add the stateful parts: `scheduler` decides *when* to publish, `writeback` applies the write policy.

---

## 5. Recipes

Templates are JSONata inside `{{ }}`. A string that is exactly one `{{ }}` keeps the value's type (numbers stay numbers); text mixed with `{{ }}` gives a string. An expression that is `undefined` **removes its key**. Full rules: `../docs/templates.md`.

### 5.1 Topics

```yaml
topic: "{{ params.prefix }}/{{ group.device }}/data"                         # parameter + device
topic: "{{ params.prefix }}/{{ $coalesce(group.asset.site, params.site) }}/{{ group.device }}"   # asset table first, else parameter
topic: "{{ params.prefix }}/{{ group.device }}/{{ points[0].externalName }}" # one topic per point: needs export.group: point
topic: "{{ $lower(group.device) }}/state"                                     # case: $lower $upper $slug $snake $camel
```

Optional levels that may be empty must be dropped, or the topic gets `//`. Build the topic in a `functions:` macro:

```yaml
functions:
  topic:
    params: [type]
    body: "$join($filter([params.prefix, $string($coalesce(group.asset.floor, '')), group.device, type], function($v) { $v != '' }), '/')"
# use: topic: "{{ $topic('events/pointset') }}"
```

Levels from the BMS itself, when there is no asset table: `$relPath(points[0], '~parent/displayName')` (the equipment or device name), `'~parent/~parent/displayName'` (one level up; for Niagara points this walks the component path), or `'tag:floorRef'` (a semantic tag). Published topics must not contain `+` or `#`.

### 5.2 Payload shapes

```yaml
points:                         # a map keyed by point name: {"sat": {...}, "fan": {...}}
  $eachMap: "{{ points }}"
  $as: p
  $key: "{{ p.externalName }}"
  $value: {present_value: "{{ p.value }}"}

readings:                       # a list: [{"name": "sat", "value": 13.4}, ...]
  - $each: "{{ points }}"
    $as: p
    $if: "{{ p.value != null }}"          # skip points without a value
    name: "{{ p.externalName }}"
    value: "{{ p.value }}"

value: "{{ points[0].value }}"            # one point per message (export.group: point)
location: {site: "{{ group.asset.site }}", room: "{{ $coalesce(group.asset.room, '$omit') }}"}   # nested; room left out when empty
version: "1.5.2"                          # a constant
```

### 5.3 Values

| Need | Template |
|---|---|
| Number, or leave the key out when it is not one | `"{{ $num(p.value) }}"` |
| Rounded | `"{{ $round($num(p.value), 2) }}"` |
| Text | `"{{ $string(p.value) }}"` |
| true/false as 1/0 (`'inverted'` flips it) | `"{{ $bool01(p.value) }}"` |
| Units | `"{{ $units(p.units, 'symbol') }}"` → `°C`; `'dbo'` → `degrees_celsius`; `'udmi'` → `Degrees-Celsius`; `'bacnet'` → `62` |
| Time | `"{{ $ts(now) }}"` (ISO UTC), `"{{ $ts(now, {'zone': 'Europe/London'}) }}"` (local offset), `"{{ $epoch(now) }}"` (ms), `"{{ $epoch(now, 's') }}"` |
| The value's own time | `p.ts` instead of `now` |
| Quality | `"{{ p.quality }}"` (1 good, 0 bad), or `"{{ p.quality = 1 ? 'GOOD' : 'BAD' }}"` |
| Enum label | `"{{ $enumLabel(p, p.value) }}"` |
| Something the device reports (make, model, firmware, serial) | `"{{ $coalesce(group.asset.make, $deviceInfo(points, 'make'), 'unknown') }}"` |

JSONata reminders: equality is `=` (not `==`), `and`/`or`, string concatenation `&`, `cond ? a : b`. A condition **without** `: b` gives `undefined`, which is handy inside `$coalesce(...)` fallbacks.

### 5.4 Device ids and point names

```yaml
export:
  device: "{{ $slug($string($coalesce($attr(p, 'device_id'), $attr(p, 'model.equipRef'), 'nf'))) }}"
  name: "{{ $coalesce($lookup(p.map, 'name'), $snake(p.name)) }}"
  group: device
```

- `$attr(p, 'x')` reads a point attribute from any layer; `'model.equipRef'` picks the model layer. Equipment-based exports usually select model points (`select: {layer: model, query: {field: {property: equipRef, exists: true}}}`, or the integration's `select`).
- A point template row from the integration's mapping is `p.map`; its `name` column is how customers rename points, so keep `$lookup(p.map, 'name')` first. An asset row's `device` replaces the device id.
- A point whose device renders empty is **not exported**. Two points with the same device + name collide and are withheld.

### 5.5 When to publish

```yaml
behaviors:
  scheduler:
    defaults:
      full_every: "{{ params.full_every }}"   # interval trigger: the whole group every 5m
      cov: true                               # change of value
      deadband: 0.5                           # COV: minimum change
      min_interval: 1s                        # COV: at most one message per second per group
      max_interval: 60s                       # heartbeat: no point unpublished longer than this
outbound:
  - name: data
    trigger: [interval, cov]                  # also: heartbeat, birth, death, connect, event:<name>
```

### 5.6 One point per message

`export.group: point`, then use `points[0]` in the topic and payload. `retain: true` on the route keeps the last value on the broker (good for state topics).

### 5.7 Commands from the broker (writes into NF)

One point per message, the point in the topic:

```yaml
inbound:
  - name: set
    topic: "{{ params.prefix }}/{device}/{name}/set"
    codec: j
    kind: write
    write:
      target: "{{ t.name }}"
      device: "{{ t.device }}"
      value: "{{ $type(msg) = 'object' ? msg.value : msg }}"    # accepts 21.5 or {"value": 21.5}
      relinquish: "{{ ($type(msg) = 'object' ? msg.value : msg) = null }}"
```

Many points per message, a map in the payload:

```yaml
    topic: "{site}/{system}/{device}/config"
    foreach: {path: "{{ msg.points }}", as: [k, v]}           # k = point name, v = its entry
    write: {target: "{{ k }}", device: "{{ t.device }}", value: "{{ v.value }}", relinquish: "{{ v.value = null }}"}
```

And always, at the top level and in the role:

```yaml
parameters:
  - {name: commands_enabled, type: boolean, default: true, label: Allow commands from the broker}
writePolicy:
  allow: "{{ params.commands_enabled = true and p.writable = true }}"   # kill switch + only writable points
  lifetime: 30m                    # released automatically; never 'none' unless the customer asks
  onLocalOverride: yield           # a BMS or operator write wins
roles:
  edge:
    behaviors: {writeback: {}}
```

`writePolicy` templates cannot call the definition's `functions:`; write expressions inline. The priority is the integration's decision (`../AGENTS.md` §4.5).

### 5.8 Ingesting data from MQTT (host role)

Usually no new protocol is needed: `generic-json` takes the topic pattern and JSONata paths as parameters (`../AGENTS.md` §6.3). Write a host protocol only when the payload cannot be described that way; follow `generic-json`'s `host` role (`identity`, `inbound` with `kind: data`, `foreach`, `point.key`) and give every point a stable `key`.

### 5.9 Variants

- `extends: <id>` deep-merges your file over the base: objects merge, scalars replace, arrays of named items merge **by name**, `$remove: true` deletes a named item, `$replace: true` replaces an object instead of merging. `metadata` is never inherited. Example: `examples/udmi-electracom.yaml`.
- For one site only, use the integration's `overrides` instead of a new protocol: `"overrides": {"roles": {"edge": {"outbound": [{"name": "pointset", "topic": "…"}]}}}`.

### 5.10 Validation rules

Encode the spec's rules so every rendered message is checked (in preview, in fixtures, and at runtime per the integration's `validate`):

```yaml
validation:
  - {rule: numeric, path: "$.readings[*].value"}
  - {rule: forbidden_chars, path: "$..name", chars: " ?=\""}
  - {rule: unique, path: "$..name", scope: integration}
  - {rule: timestamp, path: "$.ts", format: iso_utc, digits: [3]}
  - {rule: json_schema, schema: "udmi/1.5.2/events_pointset.json", routes: [pointset]}
  - {rule: max_bytes, value: 262144}
```

---

## 6. Fixtures: what they really check

**Outbound (edge):** `context` is `{group: {device, asset}, points: [...], now}`; each point needs `uuid` and `externalName`, plus `value`, `units`, `ts`, `quality`, `attrs` as needed. The route renders once; `expect` is compared with:
- `topic`, `payload`: the **first** message;
- `messages`: all messages, e.g. `messages: [{retain: true, qos: 1}]` to check QoS and retain;
- `valid: true`: every message passes the `validation:` rules; `count`: the number of messages.

**Inbound commands (edge):** `given.points` seeds the exported points (`uuid`, `name`, `device`, `externalName`, `writable`) so write targets resolve; without them every target is "unknown". `inbound` is `{topic, payload}`. Expect `writes: [{uuid, value}]` or `[{uuid, relinquish: true}]`, and `errors: []` or the exact messages (`"unknown write target <device>/<name>"`).

**Inbound data (host):** expect `points: [{key, name, value, ts, units}]`.

Matching rules:
- Expectations are **subsets**: keys you leave out are not checked. Add `exact: true` to fail on extra keys.
- Arrays match **in any order** unless `exact: true`; an empty array means "none".
- Numbers compare with a 1e-9 tolerance.
- `params` on a fixture sets parameter values for that fixture only.
- An inbound `payload` that is an object or a number is encoded with the route's codec. A **string is sent as raw text**: for the JSON string `"on"` write `payload: '"on"'`. Use `payload_b64` for binary.

---

## 7. Pitfalls

| Symptom | Cause, fix |
|---|---|
| `qos must be integer` | `qos` and `retain` cannot be templates. Use a literal; change it per site with an integration `overrides`. |
| A parameter "does nothing" | Unknown `params` are ignored silently: check the spelling against `parameters:`. Parameter names match `^[a-z_][a-z0-9_]*$`. |
| A duration compares wrongly | Templates see `duration` parameters in **milliseconds** (`params.full_every` = 300000). In behavior options, `"{{ params.full_every }}"` alone is converted for you. |
| A key is missing from the payload | Its expression is `undefined` (a path typo, or a conditional without `: else`). Render it alone: `"dbg={{ expr }}"`. |
| A number arrives as a string | The template mixes text and `{{ }}`. Make the value exactly `"{{ expr }}"`. |
| Topic contains `//` | An empty level: drop empty levels (§5.1). |
| Points are missing in a real preview | `export.device` rendered empty, or a name collision (`status` → exporter issues), or the integration's `select` does not match them. |
| `unknown write target dev/name` | The command's name is not the point's `externalName` on that device. Fixtures need `given.points`. |
| `Attempted to invoke a non-function` | A misspelled function, or a `functions:` macro called from `writePolicy`. |
| The change has no effect on a site | Same `id` and `version` as before but not re-imported, or no `admin reload`. Bump `version`; a local file with the same id and version wins over a bundled one. |
| `unknown behavior 'x'` breaks every protocol | One file in `local/protocols/` names a behavior that does not exist; fix or delete it (`../AGENTS.md` §7.5). |

---

## 8. Definition of done

- [ ] Every example in the customer's spec is a fixture, with `exact: true` where the spec is strict.
- [ ] Every route has at least one fixture; inbound command fixtures use `given.points`.
- [ ] The spec's rules are `validation:` rules, and outbound fixtures assert `valid: true`.
- [ ] `nf-mqtt-bridge validate` and `nf-mqtt-bridge fixtures` pass (and `npm test` when the file is in `protocols/`).
- [ ] Changing one expected value makes its fixture fail.
- [ ] Commands: `writeback` behavior, `allow` with `p.writable`, a finite `lifetime`, a kill-switch parameter.
- [ ] `metadata.description` says what the protocol does in one line; the file starts with a short comment describing the topics and payloads.
- [ ] No secrets, no site-specific values hard-coded (use parameters).

---

## 9. A prompt for the person asking

> Write an MQTT Bridge protocol for the attached spec. Follow `protocols/AGENTS.md`: start from the closest template, turn every example in the spec into a fixture first, then write the routes until `npx nf-mqtt-bridge validate` and `npx nf-mqtt-bridge fixtures` pass. Save it as `protocols/examples/<id>.yaml`. Tell me which parts of the spec you could not express, and any assumptions you made.
