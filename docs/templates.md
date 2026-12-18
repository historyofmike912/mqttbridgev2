# Template language guide

Protocol definitions describe topics and payloads with **templates**: JSON/YAML values in which strings may contain `{{ <expression> }}`. Expressions are [JSONata](https://docs.jsonata.org/), plus a small function library for building automation. This guide explains the rules with examples. The normative definition is `docs/protocol-format.md` §5.

The implementation is `lib/template` (`compileValue`, `compileTemplate`). Every example below was evaluated with it, using this context:

```js
now    = 1728400000000                      // 2024-10-08T15:06:40Z
params = {registry_id: "ZZ", prefix: "nf"}
group  = {device: "AHU-1", asset: {floor: 3, site: "HV"}}
points = [
  {uuid: "u1", name: "Supply Air Temp", externalName: "supply_air_temperature_sensor", value: 13.4,
   ts: 1728400000000, units: "DEGREES_CELSIUS", quality: 1, attrs: {device_id: "AHU-1", "model.equipRef": "AHU-1"}},
  {uuid: "u2", name: "Fan Status", externalName: "fan_status", value: true,
   ts: 1728399990000, units: null, quality: 0, attrs: {}, map: {polarity: "inverted"}}
]
p      = points[0]
```

---

## 1. Interpolation rules

| Template string | Result | Rule |
|---|---|---|
| `"{{ p.value }}"` | `13.4` (a number) | A string that is **exactly one** `{{ }}` keeps the expression's type. |
| `"{{ params.prefix }}/{{ group.device }}/values"` | `"nf/AHU-1/values"` | Text mixed with expressions gives a string. |
| `"v={{ p.value }} at {{ nope }}"` | `"v=13.4 at "` | In a mixed string, `undefined`/`null` become `""`. |
| `"x{{ group.asset }}"` | `"x{\"floor\":3,\"site\":\"HV\"}"` | Objects are stringified as JSON. |
| `"{{ nope }}"` | *(key omitted)* | A missing path is `undefined`, and an `undefined` value **removes its key** (or its array element). |
| `"{{ null }}"` | `null` | Write `null` to emit JSON `null`. |
| `"$omit"` / `"{{ cond ? x : '$omit' }}"` | *(key omitted)* | Explicit omission. |
| `"plain text"` | `"plain text"` | No `{{` means a literal. |

There is **one** rule for expressions: they always sit inside `{{ }}`. Raw JSONata without braces is accepted only in a `$expr` directive and in `functions:` macro bodies.

These fields must be a single expression (`{{ … }}`): `when`, `foreach.path`, `foreach.where` and `point.key`. `export.select` may be a literal query object (`udmi` uses `{layer: model, query: …}`) or an expression.

### JSONata in 60 seconds

| Want | Write |
|---|---|
| Path access | `p.attrs.device_id`, `msg.pointset.points` |
| String concatenation | `t.device & '/' & m.name` |
| Conditional | `p.quality = 1 ? 'good' : 'bad'` |
| Equality / logic | `=`, `!=`, `and`, `or`, `$not(x)` |
| Filter | `points[quality = 1]` → only the good points |
| Map | `points.externalName` → array of names |
| Aggregate | `$count(points)`, `$max(points.ts)`, `$sum(...)`, `$distinct(...)` |
| Exists | `$exists(p.value)` |
| Built-ins | `$string`, `$number`, `$lowercase`, `$replace(s, /re/, 'x')`, `$substring`, `$split`, `$join`, `$keys`, `$lookup`, `$fromMillis` … |
| Local variable | `($n := $count(points); $n > 0 ? $n : null)` |

---

## 2. Structured payloads and directives

A payload template is any JSON/YAML value. It is rendered recursively, and these directives are recognized.

### `$eachMap`: build an object from a list

```yaml
points:
  $eachMap: "{{ points }}"
  $as: p
  $key: "{{ p.externalName }}"
  $value:
    present_value: "{{ p.value }}"
```
→ `{"points": {"supply_air_temperature_sensor": {"present_value": 13.4}, "fan_status": {"present_value": true}}}`

When the expression is an **object**, its entries are iterated, and `$as` is bound to `{key, value}`.

### `$each`: build an array from a list

```yaml
tags:
  - $each: "{{ points }}"
    $as: q
    $if: "{{ q.quality = 1 }}"
    name: "{{ q.externalName }}"
    i: "{{ $index }}"
```
→ `{"tags": [{"name": "supply_air_temperature_sensor", "i": 0}]}`

- `$as` defaults to `item`, and `$index` is the position.
- `$if` filters each element.
- With `$value`, the element can be something other than an object:

```yaml
names:
  - {$each: "{{ points }}", $value: "{{ item.externalName }}"}
```
→ `{"names": ["supply_air_temperature_sensor", "fan_status"]}`

### `$if`: conditional object

```yaml
opt:  {$if: "{{ false }}", x: 1}
keep: {$if: "{{ true }}",  y: 2}
```
→ `{"keep": {"y": 2}}`

### `$merge`: deep-merge rendered parts

```yaml
$merge:
  - {a: 1, b: {c: 2}}
  - {b: {d: "{{ p.value }}"}}
```
→ `{"a": 1, "b": {"c": 2, "d": 13.4}}`

### Templated keys

```yaml
"{{ p.externalName }}": {v: "{{ p.value }}"}
```
→ `{"supply_air_temperature_sensor": {"v": 13.4}}`

### `$expr`: the whole payload as raw JSONata

```yaml
payload:
  $expr: "{'n': $count(points), 'first': points[0].externalName}"
```
→ `{"n": 2, "first": "supply_air_temperature_sensor"}`

Use this only when the structured form cannot express the payload.

### `$delete`: document patches only

In a host `writes.patch`, used for UDMI backend config, `"$delete"` removes the key from the target document. That is how a `set_value` is relinquished. Everywhere else it behaves like `$omit`.

```yaml
writes:
  document: config
  patch:
    pointset:
      points:
        $eachMap: "{{ writes }}"
        $as: w
        $key: "{{ w.point.attrs.udmi_point_name }}"
        $value: {set_value: "{{ w.relinquish ? '$delete' : w.value }}"}
```

### Omitting optional fields

```yaml
partial_update: "{{ $exists(partial) and partial ? true : '$omit' }}"
```

The key is present only on partial (COV) messages.

---

## 3. Context variables

Every template sees:

| Name | Content |
|---|---|
| `params` | The integration's parameter values, with defaults applied. `duration` parameters are **milliseconds**. |
| `integration` | `{id, name, role}` |
| `conn` | `{id, clientId, provider}` |
| `now` | render time, epoch ms |
| `session` | `{started, epoch}` (`epoch` is the Sparkplug bdSeq, maintained by `session_death`) |

**Outbound routes** (edge, plus host writes) add:

| Name | Content |
|---|---|
| `points` | The PointViews of this message's group (see below) |
| `group` | `{key, device, asset}` |
| `trigger` | `interval`, `cov`, `heartbeat`, `birth`, `death`, `event` or `write` |
| `partial` | `true` when only the changed points are included |
| `event` | the event payload, for `event:<name>` triggers |
| `writes` | host writes only: `[{point, value, priority, relinquish, command}]` |

**Inbound routes** add:

| Name | Content |
|---|---|
| `t` | Topic captures from the route's pattern, e.g. `t.device` |
| `topic` | The full topic |
| `msg` | The decoded payload (the codec's canonical tree) |
| `props` | MQTT 5 properties (`userProperties`, `contentType`, …), or `{}` |
| `<as>` | The current `foreach` item; with `as: [k, v]`, key and value |
| `captured` | Values stored by `capture:` on earlier messages from the same device |

**A PointView** (`p`, and each element of `points`):

| Field | Example |
|---|---|
| `uuid`, `name`, `layer` | `"u1"`, `"Supply Air Temp"`, `"hpl:bacnet:1"` |
| `attrs` | Merged attributes. Other layers' attributes are prefixed: `attrs["model.equipRef"]`. Prefer `$attr(p, 'model.equipRef')`. |
| `class`, `markers` | From the model layer |
| `units` | NF enum name (`DEGREES_CELSIUS`) or `null` |
| `value`, `ts` | Typed value; observed time in epoch ms |
| `quality` | `1` good, `0` bad (stale, fault, out of service, or an error newer than the value) |
| `status` | `{stale, fault, error}` |
| `writable` | boolean |
| `device`, `externalName` | The results of `export.device` and `export.name` (after mapping and pinning) |
| `asset`, `map` | The matched mapping rows (`{}` when none) |
| `changed`, `trigger` | Per-point COV information |
| `historical` | `true` when `store_and_forward` replays it |

Behaviors add variables: `seq`, `alias`, `config`, `writeback.*`, `host.*`, and functions such as `$wbValueState(d, p)`. See `docs/behaviors.md`.

---

## 4. Function library

All JSONata built-ins are available, plus these:

| Call | Result |
|---|---|
| `$ts(now)` | `"2024-10-08T15:06:40.000Z"` |
| `$ts(now, {'zone': '+01:00', 'digits': 0})` | `"2024-10-08T16:06:40+01:00"` |
| `$ts(now, {'zone': 'Europe/London'})` | `"2024-10-08T16:06:40.000+01:00"` (IANA zones honour DST) |
| `$epoch(now, 's')` | `1728400000` (default unit `ms`) |
| `$parseTime('2024-10-08T15:06:40Z')` | `1728400000000` |
| `$parseTime(1728400000)` | `1728400000000` (seconds or ms, auto-detected) |
| `$pad(3, 2)` | `"03"` (optional third argument: the pad character) |
| `$sanitize('Zone 1 "temp"', ' "')` | `"Zone_1__temp_"` (optional third argument: the replacement) |
| `$slug('Supply Air Temp')` | `"supply-air-temp"` |
| `$snake('Supply Air Temp')` | `"supply_air_temp"` |
| `$camel('Supply Air Temp')` | `"supplyAirTemp"` |
| `$lower('AHU-1')`, `$upper('ahu')`, `$trim(s)` | `"ahu-1"`, `"AHU"` |
| `$uuid5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'AHU-1/sat')` | `"70246b07-e003-5712-a42e-66f25926c88e"` |
| `$md5uuid(ns, name)` | UUID v3. This is the derivation NF's own services use, which keeps uuids compatible. |
| `$bool01(true)` / `$bool01(true, 'inverted')` / `$bool01('off')` | `1` / `0` / `0` |
| `$num('12.5')` / `$num('abc', -1)` | `12.5` / `-1` (without a default: `undefined`) |
| `$round(13.456, 1)` | `13.5` |
| `$tidy(73.27999877929688)` / `$tidy(73.27999877929688, 1)` | `73.28` / `73.3`: drops float32 noise (a value that is exactly a 32-bit float, as NF stores most analog points, becomes its shortest decimal); with a second argument ≥ 0 it rounds like `$round`. Non-numbers pass through. |
| `$units('DEGREES_CELSIUS', 'udmi')` | `"Degrees-Celsius"` |
| `$units('DEGREES_CELSIUS', 'dbo')` | `"degrees_celsius"` |
| `$units('DEGREES_CELSIUS', 'symbol')` | `"°C"` |
| `$units('DEGREES_CELSIUS', 'bacnet')` | `62` |
| `$unitsFrom('°C', 'symbol')`, `$unitsFrom('degrees-celsius', 'udmi')`, `$unitsFrom('kW')` | `"DEGREES_CELSIUS"`, `"DEGREES_CELSIUS"`, `"KILOWATTS"` |
| `$attr(p, 'device_id')`, `$attr(p, 'model.equipRef')` | `"AHU-1"`, `"AHU-1"` |
| `$coalesce(null, '', 'x')` | `"x"` (skips undefined, null and `""`) |
| `$enumIndex(p, 'On')` / `$enumLabel(p, 1)` | Enum label ↔ index, using the point's enum |
| `$deviceInfo(points, 'make')` | `"Senticon Ltd"`: a property the device reports, read from the points' `device_prop_*` attributes (the BACnet driver copies the Device object's properties onto every point). Short names: `make`/`vendor`, `model`, `firmware` (firmware-revision, else application-software-version), `software`, `serial`, `name`, `location`, `description`; or any `device_prop_` property. The first point that reports it wins; empty, `N/A`, `unknown` and similar count as not reported, so `$coalesce(…)` falls through. |
| `$relPath(p, '~parent/displayName')` | A name relative to the point, Niagara-style: `displayName` (the point), `~parent/displayName`, `~parent/~parent/displayName`, …, or `tag:<attribute>` for a semantic tag on any layer (`tag:siteRef`). Niagara (Fox) points walk their component `path`, so the parent of `/Drivers/Net/AHU1/points/SAT` is `points` and its grandparent `AHU1` (`$xx` escapes decoded). Other points: parent = equipment (model `equipRef`, else the NF parent name, else the BACnet device name), grandparent = site (`siteRef`). Undefined when the level does not exist. |

### Definition macros (`functions:`)

```yaml
functions:
  topic:
    params: [dev, suffix]
    body: "params.prefix & '/' & dev & '/' & suffix"      # raw JSONata
  lts:
    params: [ms]
    body: "$ts(ms, {'zone': params.timezone})"
```

Call them as `"{{ $topic(group.device, 'events') }}"`. Inside the body, the arguments are bound as `$dev` **and** as `dev`, and the whole route context (`params`, `group`, …) is visible. Bodies can be multi-line JSONata blocks: `( $a := …; $b := …; result )`. See `protocols/examples/udmi-electracom.yaml` (`etopic`) and `ms-sdlt.yaml` (`value`).

---

## 5. Topics

**Publish topics** are rendered strings:

```yaml
topic: "/r/{{ params.registry_id }}/d/{{ group.device }}/events/pointset"   # → /r/ZZ/d/AHU-1/events/pointset
```

After rendering, a topic must not contain `+` or `#`. Providers add rules of their own (`docs/providers.md`).

**Inbound patterns** bind captures in `t`:

```yaml
topic: "spBv1.0/{group}/{type:NDATA|DDATA}/{node}/{device?}"
# spBv1.0/G/DDATA/N/D → t = {group: G, type: DDATA, node: N, device: D}; subscribes spBv1.0/+/+/+/#
topic: "{{ params.prefix }}/{device}/{rest...}"
# nf/AHU-1/a/b → t = {device: AHU-1, rest: "a/b"}
```

| Segment | Matches |
|---|---|
| `literal` | exactly that level |
| `{x}` | one level |
| `{x:A\|B}` | one level, from the list |
| `{x?}` | one level or nothing (trailing levels only) |
| `{x...}` | every remaining level (last segment only) |
| `{{ expr }}` | rendered once at start from `params`/`integration`/`conn` |

---

## 6. Inbound mapping, by example

A JSON feed `plant/chiller-2/data` with `{"readings": [{"id": "chwst", "v": 6.7, "t": 1728400000, "u": "degC"}]}`:

```yaml
inbound:
  - name: telemetry
    topic: "plant/{device}/data"
    codec: j
    kind: data
    foreach: {path: "{{ msg.readings }}", as: r, where: "{{ $exists(r.v) }}"}
    point:
      key: "{{ t.device & '/' & r.id }}"           # identity → stable uuid
      name: "{{ t.device & '/' & r.id }}"
      parent: "{{ t.device }}"
      attrs: {point_name: "{{ r.id }}"}
      units: "{{ $unitsFrom(r.u) }}"
      value: "{{ r.v }}"
      timestamp: "{{ $parseTime(r.t) }}"
```

This ingests a point with key `chiller-2/chwst`, value `6.7`, ts `1728400000000` and units `DEGREES_CELSIUS`.

To iterate over an object's entries, use `foreach: {path: "{{ msg.points }}", as: [k, v]}`.

---

## 7. Debugging templates

- **Compile errors** name the definition path and the expression, for example `roles.edge.outbound[0].payload.points[0].value: JSONata syntax error at position 9: Unexpected end of expression`. `validate` and `import-protocol` add the YAML line number.
- **Runtime errors** (for example `Attempted to invoke a non-function (in {{ $nofn(1) }})`) show up in fixture results, in `preview.errors` and in the message log.
- Offline:
  - `npx nf-mqtt-bridge render <file> --route <name> --context ctx.json` renders one route.
  - `--inbound msg.json --role host` dry-runs an inbound message.
- On a site: `admin preview` (see `AGENTS.md` §3.5).
- A key that is missing from your output is almost always an expression that evaluated to `undefined` (a path typo). Render the expression on its own, in a mixed string such as `"dbg={{ x }}"`, to see it.
