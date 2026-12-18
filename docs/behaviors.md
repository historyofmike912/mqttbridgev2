# Behaviors

Behaviors are the named, stateful pieces of a protocol that templates alone cannot express. A role enables them under `behaviors:`, keyed by name, with an options object:

```yaml
roles:
  edge:
    behaviors:
      scheduler: {defaults: {full_every: 5m, max_interval: 60s}}
      pinned_names: {}
      writeback: {fullDocument: [config]}
```

The plugin interface (hooks, the `api` object, the order in which hooks run) is in `docs/internals.md` §7. This file is the option reference.

**Options from parameters.** Any option value may be a `{{ }}` template over `params`, `integration`, `conn` or `site`; the engine renders it before the behavior is created (e.g. `scheduler: {defaults: {full_every: "{{ params.sample_rate }}"}}`). An option that is exactly `{{ params.<duration parameter> }}` becomes `"<ms>ms"`. Option strings that use other variables (`device`, `writes`, `event`, …) are passed through unchanged for the behavior to evaluate later. Durations accept `500ms`, `30s`, `5m`, `1h`, ISO-8601 `PT5M`, or a number of seconds.

## Integration event bus

Behaviors talk to each other and to routes through `api.emit` / `api.on`. A route with `trigger: event:<name>` fires on the same events.

| Event | Emitted by | Payload | Consumed by |
|---|---|---|---|
| `config.rates` | `config_apply` (UDMI `sample_rate_sec`, `sample_limit_sec`), Electracom config | `{route?, device?, group?, sample_rate_sec?, sample_limit_sec?, full_every?, min_interval?, max_interval?, deadband?, reset?}` | `scheduler` |
| `writeback.state` | `writeback`, on every value_state change | `{device, point, uuid, value_state, status, etag}`. `value_state: null` means the entry was removed (relinquished or expired) | `document` (UDMI state), routes |
| `writeback.disable` / `writeback.enable` | anyone (admin action, a config field, an event route) | `{enabled?, release?: true}` | `writeback` (kill switch) |
| `writeback.release` | `host_state` (primary host offline), anyone | `{reason?}` | `writeback`: releases every held write; the kill switch is untouched and new writes are accepted |
| `document.patch` | `outbound_writes` when `writes.document` is set | `{document, key, device, patch, writes}`. `patch` is rendered in patch mode, so `"$delete"` removes a key | `document` |
| `write.ack` | `kind: ack` routes (`event: {name: write.ack, data: …}`) | one ack, or an array of acks: `{uuid \| point: {uuid}, ok?, value_state?, message?}` | `outbound_writes` (`confirm: ack_field`) |
| `points:update` | the engine, on every NF value update | `{uuid, value, ts, view}` | `outbound_writes` (`confirm: echo`) |
| `points:selection` | the engine, when a periodic re-selection adds or removes points | `{added: [uuid], removed: [uuid]}` | routes, behaviors |

---

## Engine behaviors

### `scheduler`

**Roles:** edge (and any role with outbound routes). It owns the `interval`, `cov` and `heartbeat` triggers. The engine groups points (`export.group` / `route.group`), pages messages (`route.paging`) and renders. The scheduler decides **when** each group is published.

```yaml
scheduler:
  defaults:                # every managed route
    full_every: 5m         # interval trigger: publish the whole group (default 60s when the route has `interval`)
    max_interval: 60s      # heartbeat trigger: no point goes longer than this unpublished (default 60s when the route has `heartbeat`)
    min_interval: 0s       # rate limit for COV publishes per group; changes are coalesced
    deadband: 0            # COV: absolute change needed (per point override: p.map.deadband / p.map.cov_increment)
    deadband_percent: 0    # COV: change needed as a % of the last published value
    cov: true              # set false to ignore the route's cov trigger
    partial: true          # COV messages carry only changed points (false: the whole group)
    heartbeat_payload: all # all: the whole group | due: only points past max_interval
    cov_delay: 0s          # extra coalescing window for bursts
  routes:
    pointset: {full_every: 10m}   # per-route overrides, by route name
  pauseOffline: true       # do not publish while the MQTT session is down
  republishOnConnect: true # full publish of every group after the first connect and every reconnect
  minPeriod: 1s            # floor for full_every and max_interval, runtime config.rates included
```

- **Precedence:** `defaults` < `routes.<name>` < `route.schedule` (if the schema allows it) < runtime `config.rates` (global, then per device/group).
- **COV:** a point counts as changed when its value moved by at least the deadband, or its quality changed, since **this route** last published it. A point that was never published counts as changed.
- **Heartbeat:** it is tracked per point. Interval and COV publishes reset the clock of the points they carry.
- **Per-point trigger:** `p.trigger` is set to `cov`, `heartbeat` or `interval`, and `p.changed` is set as well.
- **`config.rates` mapping:** `sample_rate_sec` sets both `full_every` and `max_interval`. `sample_limit_sec` sets `min_interval`. `{reset: true}` removes an override.
- **`minPeriod`:** a `full_every` or `max_interval` below it (for example `sample_rate_sec: 0.001` in a broker config) is raised to it, with one warning per route and group and `counters.clamped` in the status, so a bad or hostile config cannot flood the broker.
- **Engine contract:**
  - Groups come from `api.groups(routeName)` (a Map or an array of `{key, device, asset, points}`), from `api.exporter.groupsFor(route)`, or are pushed with `instance.setGroups(groups, routeName?)`.
  - The engine calls `instance.onPointUpdate(view)` on every value update.
  - The scheduler publishes with `api.publish(route, {group, points, trigger, partial})`.
  - `instance.triggers = ['interval','cov','heartbeat']` tells the exporter not to run its fallback timers.
  - `instance.markPublished(route, points)` records values as already sent (the engine's `api.markPublished` calls it; `birth_certificates` does so after each DBIRTH page for its `dataRoutes`, so the next DDATA does not repeat them).
- **Status:** per route and group: point count, pending changes, publish count, last publish time and effective rates.

### `pinned_names`

**Roles:** edge. It freezes each point's external name (by uuid) the first time the point is rendered, so that NF renames do not change what consumers see. DMCE requires this. The engine calls `instance.pinName(view, renderedName)` while computing `p.externalName`, and the engine's own collision pass runs afterwards.

```yaml
pinned_names:
  collisions: withhold   # withhold | suffix | error   (default: export.collisions, else withhold)
  scope: device          # device | integration: where names must be unique
  pinned: {}             # uuid -> name; operator pins, normally from the integration file's `pinned`
  warnOnDrift: true
  enabled: true
```

- **Store:** `pinned:<uuid>` → `{name, device, rendered, at, mapped?}` in the integration store, which survives restarts.
- **Drift:** when the rendered name differs from the pinned one, the pinned name is kept, a warning is logged once per new rendered value, and the drift is listed in `status().drift`.
- **Names from the mapping win:** when the rendered name is the point template's `name` (`p.map.name`), it replaces the pinned name (the engine passes `pinName(view, name, {mapped: true})`), so a point-template CSV imported after the integration first ran takes effect. Changing a template's `name` renames the point the same way. Only NF renames are frozen. If another point already holds the mapped name, the old pin stays and a warning is logged.
- **Collisions with names already pinned for another uuid:**
  - `suffix`: picks the first free `_2`, `_3`, … and pins it.
  - `withhold`: the newcomer keeps the rendered name and is **not** pinned. The engine then withholds it, and it is retried on every recompute.
  - `error`: like `withhold`, but logged as an error.
  All collisions are listed in `status().collisions`.
- **`instance.reset(uuid?)`** forgets pins. Do not run it on a live SDLT integration without telling the customer.

### `writeback`

**Roles:** edge. It applies inbound MQTT writes (`kind: write|config` routes) to NF. Every write goes through the command service. The write policy itself is specified in `docs/protocol-format.md` §8, and its mapping onto command-service calls is in `docs/internals.md` ("Write policy → command service").

```yaml
writeback:
  writePolicy: {}          # behavior-level policy (between protocol writePolicy and integration writePolicy)
  fullDocument: [config]   # routes whose messages are full desired-state documents (true = all write routes)
  awaitConfirm: false      # true: onWrites waits for echo / point_error_window / pending confirmation
  pendingWindowMs: 3000    # command_reply: how long to watch the command's pending writes
  pendingRecheckMs: 15000  # how often a write NF has not delivered yet is checked again
  auditSize: 200
  observeOverrides: true   # follow ObserveRawCommandActions for onLocalOverride / hold transitions
  overridePollMs: 15000    # overrideDetect: value — how often held points' latest values are compared with ours
  keepaliveMarginMs: 3600000
  writeLayer: null         # layer sent with each write (default: the point's hpl: layer)
  readOnly: false          # forced on by integration readOnly
```

**Policy layering** (later wins, key by key):

1. defaults;
2. protocol `writePolicy`;
3. the behavior's `writePolicy`;
4. the integration's `writePolicy`;
5. the point's `p.map.writePolicy` (an object, or a JSON string from CSV).

String values containing `{{ }}` are templates evaluated per write. Each write is evaluated with `{params, integration, now, p, w, value, group: {key, device, asset}}` plus the inbound context (`t`, `msg`, `topic`, …).

**Defaults:**

```
enabled: true, allow: <p.writable>, priority: 10, context: device,
contextName: "mqtt:{{ integration.id }}:{{ group.device }}"   (integration: "mqtt:{{ integration.id }}", point: "mqtt:{{ integration.id }}:{{ p.uuid }}"),
lifetime: none, extendOnWrite: true, onConflict: hold, onLocalOverride: yield, reassertAfter: 0s,
overrideDetect: [command], overrideAfter: 60s, overrideTolerance: 0,
onError: keep, relinquish: [onNull], onDisconnect: keep, dedupe: true, confirm: command_reply
```

**Policy options:**

- **Lifetime:**
  - `none`: a command with no end. The service caps expirations at 24 h, so it is started at 24 h and extended about 1 h before each expiry.
  - A duration literal, e.g. `30m`, or a number of seconds.
  - An expression. A numeric result is **milliseconds**, an ISO string is an **absolute expiry**, and a duration string is a duration. UDMI uses `lifetime: "{{ msg.pointset.set_value_expiry }}"`.
  - Lifetimes over 24 h are kept alive up to the target.
  - An expiry in the past makes the write `invalid`.
  - A repeated, deduplicated value still refreshes the lifetime: a UDMI config with the same `set_value` but a new expiry moves the timer, earlier or later.
- **Contexts:**
  - `message` starts a new command for each inbound message, and those commands are never kept alive.
  - Contexts are adopted by name after a restart.
  - A command that disappears (cancelled elsewhere, expired) is restarted on the next write. Its points are then reported as released.
- **`onConflict: yield`:** sends `cancel_on_conflict` for points this integration does not already hold. The service also counts a value in the slot from our own command as a conflict, so re-writes of held points go without the flag. A refused write is `overridden` ("Exclusivity violation").
- **`onLocalOverride`** reacts to a local override of a point we hold. What counts as one is set by **`overrideDetect`** (a list; default `[command]`):
  - `command`: a `WRITE` action from another NF command on the point, meaning its value reached the device.
  - `value`: the point's value moves away from ours **outside NF**: a BMS front end (Niagara, WebCTRL, …) or the controller itself, which the command service never sees. Every `overridePollMs` the behavior reads the latest values of the points it holds. A point is armed once its value has matched ours (so a write that never landed is a confirm failure, not an override); an armed point whose value then stays different for **`overrideAfter`** (default `60s`) is overridden. **`overrideTolerance`** (absolute, numeric points) absorbs device rounding. Detection time depends on how often NF polls the point: at least `overrideAfter`, plus up to one poll period of the driver and one `overridePollMs`.
  - With `value`, a BMS write at a **lower** priority than ours does not change the point's value, so it is not seen; a write at a higher priority (e.g. an operator at 8 over our 10) is.

  Then:
  - `yield`: clears ours. Electracom: "a local BMS write releases the broker override".
  - `hold`: keeps our slot. The point is `overridden` until our value is seen again (command: our command's value is written again; value: the point's value matches ours again), then `applied`.
  - `reassert`: writes our value again after `reassertAfter`.
  - Audit entries `local_override` / `override_ended` carry `source: command | value`.
- **`relinquish`:**
  - `onNull`: a null value, or a route `relinquish` that is true, clears our slot.
  - `onAbsent`: on a full-document route (`fullDocument` option, `route.fullDocument`, or `ctx.fullDocument`), points this integration holds **for that device** but which the message does not write are cleared. This runs in `afterInbound`, so a document with no writes at all still works.
  - `never`.
- **`onDisconnect`:** `keep` | `release` (cancel every context command when the MQTT session drops) | `release_after:<dur>` (a reconnect within the grace period cancels the release).
- **`enabled` / kill switch:**
  - `enabled: false`, or a template that evaluates falsy, refuses writes as `invalid`.
  - At runtime, `writeback.disable` (or `instance.setEnabled(false)`) refuses all writes **and releases** every held write, unless `{release: false}` is passed.
  - At start, `enabled` is evaluated with `params` (no point). When it is off, for example a kill-switch parameter turned off and the integration reloaded, the writes held from before are released (their commands cancelled), unless `releaseOnDisable: false`. `udmi` and `udmi-electracom` set `enabled: "{{ params.writeback_enabled = true }}"`.
- **`readOnly`** integrations refuse everything without calling NF.
- **`dedupe`:** the last value per uuid, together with its context and priority, is persisted, so retained or repeated configs do not rewrite. A point that was overridden or failed is always rewritten.
- **`confirm`:**
  - `none`: applied when the call returns.
  - `command_reply`: errors in the reply, **plus** the command's pending writes. Inside a command, device errors do not fail `Write`; they show up as `pendingWrites[].status = PENDING_WRITE_BACKOFF`, which becomes `failure`, while a pending write that clears becomes `applied`. A write still scheduled after `pendingWindowMs` stays `updating` ("write still pending delivery").
  - `point_error_window:<dur>`: after the window, a point error newer than the write means `failure`. The command's pending writes are checked too, because a device error can reach the point well after the window while NF retries with backoff: a write in backoff is `failure`, a scheduled one stays `updating`, and only a write NF no longer holds as pending is `applied`.
  - **Pending writes are followed** every `pendingRecheckMs` until NF delivers them (`applied`, also after a `failure` when a retry gets through), the command ends first (`failure`: "the command ended before NF delivered the write"), or a newer write or a release replaces them. Each change is audited as `delivery`. A failed command lookup decides nothing.
  - **Failure messages** say what NF could not do and what the device reported (`lib/nf/describe-error.js`), e.g. `write not delivered, NF retrying (attempt 4): NF could not read the point's current value before writing (…) ("Error reading writeback value"); device reports: unknown object (the device has no such object) [BACnet ERROR_CODE_UNKNOWN_OBJECT]`. NF's own wording stays in quotes; the device part comes from the point's latest error since the write.
  - `echo:<dur>`: the value comes back from the point within the window.

**value_state machine.** State is kept per `(device, external point name)`: `updating → applied | invalid | failure | overridden`. A relinquish or expiry removes the entry.
- **Status entries** are UDMI-shaped `{message, category: pointset.point.<state>, level, timestamp}`, with levels invalid/failure 500, overridden 300, and no status for applied.
- **Etag:** each device has an etag, a short hash of its states, which changes whenever one of them changes.

**Template variables:**
- `vars()` gives `writeback.value_state(device, point)`, `writeback.status(device, point)` and `writeback.etag(device)`.
- Plain-data mirrors are `writeback.points[device][point] = {value_state, status}` and `writeback.etags[device]`.
- The same values are available as the functions `$wbValueState(d, p)`, `$wbStatus(d, p)` and `$wbEtag(d)`.

**Engine contract:**
- `onWrites(writes, ctx)` receives the router's records `{point, uuid, target, device, value, relinquish, priority, lifetime, route}` for one message.
- It returns `{handled: true, results: [{uuid, device, point, value_state, message}], errors: [...]}`.
- Unknown targets reach `afterInbound` as `result.errors[{target, message: 'unknown write target …'}]` and are marked `invalid`.

**Status:** enabled, readOnly, effective policy, contexts (id, expiry, target), held count, counters, and the last 50 audit entries. The full ring is available from `instance.audit()`.

### `outbound_writes`

**Roles:** host. The command service hands NF writes to app-owned (ingested) points to the app's driver, which the engine serves at `/driver/write`. The engine passes them to `onWrites([{point, value, priority, relinquish, command}])`, and this behavior publishes them using the role's `writes:` block (format §6.3).

```yaml
outbound_writes:
  route: writes          # route name the engine renders for host writes (the roles.host.writes block)
  ackEvent: write.ack
  patchEvent: document.patch
  confirmRelinquish: false
```

- **Grouping:** `writes.group` (template; `w`, `p` and `point` are bound) batches the writes into one message per group.
- **Publish mode:** `api.publish(route, {group: {key, device, points}, writes, trigger: 'write'})`. The engine binds `writes` for the template.
- **Document mode** (`writes.document: config`): `writes.patch` is rendered in patch mode, with `writes` and `group` bound, and emitted as `document.patch`. The UDMI backend uses it to patch `config.pointset.points.<name>.set_value`, using `"$delete"` to relinquish.
- **`writes.confirm`:**
  - `none`.
  - `{mode: echo, timeout: 10s}`: an inbound data value for the same uuid that equals the written value. Inbound values are seen through `afterInbound` and `points:update`.
  - `{mode: ack_field, timeout}`: a `write.ack` event, or the points of a `kind: ack` route, whose `value_state` is `applied`/`ok`, which counts as success, or something else, which counts as failure. `updating` keeps waiting.
  - The string form `echo:10s` is accepted too.
- **Relinquish writes:** NF reverts a command by writing back the value read before the first write. These writes are confirmed only when `confirmRelinquish` is set.
- **Return value:** `{handled: true, results: [{uuid, ok, error}]}`, which the driver server turns into the WriteReply.

### `store_and_forward`

**Roles:** edge. While the connection is down, outbound data is queued to a bounded disk queue, `local/state/<integration>.sf.jsonl`, and replayed in order on reconnect.

```yaml
store_and_forward:
  mode: values           # values | messages
  maxMessages: 10000
  maxBytes: 10485760
  policy: drop-oldest    # drop-oldest | drop-newest
  routes: [telemetry]    # default: all routes
  triggers: [interval, cov, heartbeat]   # values mode: which renders are queued
  maxAge: 24h            # entries older than this are dropped at replay
  replayRate: 0          # messages per second during replay (0 = as fast as possible)
  preserveOrder: true    # while a backlog exists, new data queues behind it
```

- **`values` mode:** `beforeRender` returns `{skip: true}` while offline and stores the route, group and point values with their original `ts`. On reconnect each entry is rendered again through `api.publish` with `p.historical = true`, so templates can emit the original EventTime.
- **`messages` mode:** the engine calls `instance.capture({topic, payload, qos, retain, properties, route})` for messages it could not publish, and replay goes through `api.publishRaw`.
- **Offline detection:** the behavior relies on `onConnect` / `onDisconnect`, falling back to `api.connection.stats().state`.
- **Pairing with the scheduler:** set `scheduler.pauseOffline: false` so that renders keep happening while offline.

---

## Sparkplug behaviors

<!-- SPARKPLUG: owned by the sparkplug agent. -->

These five behaviors implement Sparkplug B 3.0 session semantics for `protocols/sparkplug-b.yaml` and `protocols/sparkplug-b-nf-legacy.yaml`. They read the message type and edge node from the topic captures `{group, type, node, device}` (rename with `captures:`). Option values may be templates over `{params, integration}`, e.g. `reorderTimeout: "{{ params.reorder_timeout }}"`. A templated duration parameter arrives in ms; a bare number is seconds, as elsewhere.

**Order.** On the edge, list `birth_certificates` **before** `sequence`. The engine runs every `beforeRender` hook and then merges the results in order. `sequence` hands out `seq` lazily, when its vars are merged, so a render that `birth_certificates` skips earlier in the list does not use up a number. The bundled order is:
- **Edge:** `birth_certificates, alias_table, sequence, session_death, host_state, scheduler, writeback`.
- **Host:** `birth_certificates, sequence, alias_table, session_death, host_state`.

**Events** (integration bus):

| Event | Emitted by | Payload | Consumed by |
|---|---|---|---|
| `sparkplug.seq_gap` | `sequence` (host) | `{key, group, node, device, type, expected, got, missing}` | `birth_certificates` (reorder timer) |
| `sparkplug.seq_ok` | `sequence` (host), when late messages fill every gap, or on NBIRTH | `{key, group, node, …}` | `birth_certificates` |
| `sparkplug.unknown` | `alias_table` (host), once per message with an unknown alias | `{reason: 'alias', aliases, group, node, device, key, type}` | `birth_certificates` (rebirth request) |
| `sparkplug.rebirth` | the edge `ncmd` route (`Node Control/Rebirth` = true) | `{reason}` | `birth_certificates` (NBIRTH + DBIRTHs) |
| `sparkplug.rebirth_requested` | `birth_certificates` (host), after sending a rebirth NCMD | `{group, node, device, reason}` | status, routes |
| `sparkplug.state` | the `state` route (`spBv1.0/STATE/{host}`, `kind: event`) | `{host, msg}`, where msg is the decoded STATE (3.0 JSON or 2.2 string) | `host_state` |
| `host.online` / `host.offline` | `host_state` (edge), on primary host transitions | `{host, timestamp, initial?}` | `birth_certificates` |
| `writeback.release` | `host_state` (edge) with `onHostOffline: release` | `{reason}` | `writeback` |

**Template functions:**
- **`$spAlias(p)`** (alias_table, edge): the alias of a point, given a PointView or a uuid.
- **`$spDatatype(p)`** (birth_certificates, edge): the Sparkplug datatype fixed at the point's DBIRTH.
- **`$spAliasName(key, alias)`** (alias_table, host): the metric name of an alias.

**Store keys:**
- **Persistent state:** `alias_table` (aliases) and `session_death` (bdSeq).
- **Seed-only keys:** `sequence`, `birth_certificates` and `host_state` are read once at start, which lets fixtures set up state. They are never written: after a restart the host does not know the node state and asks for a rebirth, and the edge waits for the retained STATE.

### `sequence`

**Roles:** host, edge. Handles the Sparkplug `seq` (0..255, wrapping). It is scoped per edge node, so NBIRTH, DBIRTH, NDATA, DDATA and DDEATH all share one counter.

```yaml
sequence:
  modulus: 256           # seq wraps to 0 after modulus-1
  var: seq               # edge: template variable for the allocated number
  routes: [...]          # edge: routes that carry a seq (default: every route not in exclude)
  exclude: [ndeath]      # edge: routes without one
  resetOn: [nbirth]      # edge: these routes restart the counter (NBIRTH has seq 0)
  scope: node            # host: node | device (device = NF legacy per-device counters)
  types: [NBIRTH, NDATA, DBIRTH, DDATA, DDEATH]   # host: seq-bearing messages
  birthTypes: [NBIRTH]   # host: reset the expectation (plus DBIRTH with scope device)
  validate: true         # host: false turns checking off (NF legacy: seq is a WAL version)
  gapEvent: sparkplug.seq_gap
  okEvent: sparkplug.seq_ok
  maxPending: 64         # host: missing numbers tracked per node
```

- **Edge:**
  - `beforeRender` returns `{vars: {seq}}`. The number is allocated when the engine merges the vars, and a dry run (preview, Will rendering) only peeks at it.
  - A disconnect resets the counter. The next NBIRTH starts again at 0.
- **Host:**
  - A message with the expected seq advances the counter.
  - A forward jump records the skipped numbers as pending and emits `seq_gap`. When late messages fill every pending number, it emits `seq_ok`. A number behind the counter that is not pending is counted as `late` (a duplicate, for example a QoS 1 redelivery).
  - NDEATH forgets the node. Messages are never dropped because of their seq, so their data is still ingested.
- **Status:**
  - Edge: `{next, last, allocated}`.
  - Host: per-node `{expected, pending, gaps}`, counters (`messages, gaps, filled, late, missing, resets`) and the last 20 violations.

### `alias_table`

**Roles:** host, edge. Metric aliases, which are unique per edge node and defined only in births.

```yaml
alias_table:
  scope: node                 # host: node | device (NF legacy)
  birthTypes: [NBIRTH, DBIRTH]
  dataTypes: [NDATA, DDATA]   # host: alias-only metrics here get their name filled in
  unknownEvent: sparkplug.unknown
  routes: [dbirth]            # edge: births that assign aliases to their points
  commandTypes: [NCMD, DCMD]  # edge: alias-only command metrics resolve to the point (m.uuid)
  start: 1                    # edge: first alias (the NF legacy profile uses 3: node metrics use 1 and 2)
  edgeScope: "{{ params.group_id & '/' & params.node_id }}"
  storeKey: alias_table
  persist: true
```

- **Host:**
  - **Learning.** `beforeInbound` learns `alias → name` from every birth metric that has both. An NBIRTH replaces the node's table, including the aliases of its devices. Reusing an alias for two names in one birth is counted as a conflict.
  - **Resolving.** For data messages it sets `m.name` on alias-only metrics in place, before the route's `foreach`. The bundled routes filter on `m.name != null`.
  - **Unknown aliases.** These keep `name: null` and raise `sparkplug.unknown`.
  - **Store:** `{"<group>/<node>[/<device>]": {"<alias>": "<name>"}}`. This is also the format of a fixture's `given.alias_table`.
- **Edge:**
  - **Assigning.** Every point in a birth route gets the next free alias the first time it is born. Aliases are stable for the life of the integration and survive restarts.
  - **Store:** `{"<group>/<node>": {"<uuid>": alias}}`.
  - **Commands.** DCMD/NCMD metrics with an alias get `m.uuid`. The bundled `dcmd` route writes to `{{ $coalesce(m.uuid, m.name) }}`.
  - **Dry runs** never assign aliases.

### `birth_certificates`

**Roles:** host, edge. It owns the `birth` and `death` triggers (`instance.triggers`).

```yaml
birth_certificates:
  # edge
  nodeRoute: nbirth
  deviceRoute: dbirth
  dataRoutes: [ddata]         # need a DBIRTH of their device first
  nodeDeathRoute: ndeath
  deviceDeathRoute: ddeath
  pageSize: 0                 # most metrics per DBIRTH message (0 = one message per device)
  waitForHost: false          # wait for host.online (host_state) before NBIRTH
  onHostOffline: reconnect    # reconnect | death | none   (with waitForHost)
  rebirthEvent: sparkplug.rebirth
  rebirthOnNewPoint: true     # a DDATA point missing from the device's DBIRTH re-births the device
  rebirthOnTypeChange: true   # a value that no longer fits the birth datatype re-births the device
  deathOnStop: true
  datatypes: {boolean: Boolean, number: Double, string: String, null: Double}
  # host
  reorderTimeout: 2s          # wait this long for a missing seq (0 = request at once)
  minInterval: 10s            # at most one rebirth request per node per interval
  requestOnUnknown: true      # request a rebirth for data from an unknown node, device or alias
  rebirth: {topic: "{ns}/{group}/NCMD/{node}", namespace: spBv1.0, metric: "Node Control/Rebirth", codec: <first sparkplug codec>, qos: 0}
  storeKey: birth_certificates   # host: seed-only, {nodes: {"G/N": {devices: [..]}}}
```

- **Edge:**
  - **Full birth.** On every MQTT session (`onConnect`, including one after a credential refresh, which has no `onDisconnect`) and on `sparkplug.rebirth`, it publishes NBIRTH and then one DBIRTH per device group, from `api.groups(deviceRoute)`. Births carry current values. Concurrent requests are coalesced. Each full birth starts a new generation. A device that was born in the previous generation but is gone now gets a DDEATH.
  - **Data before birth.** A render of a `dataRoutes` route is skipped while the node is not born. A device without a DBIRTH in this generation gets one before its DDATA (`api.publish(deviceRoute, …)` from inside `beforeRender`). So does a device with a new point or a point whose value type changed.
  - **Datatypes.** These are fixed per point at its DBIRTH and exposed as `$spDatatype(p)`. A `null` value keeps the previous datatype.
  - **Primary host** (`waitForHost`). Births wait for `host.online`. On `host.offline` it publishes NDEATH and, with `reconnect`, calls `api.connection.reconnect()`, so the next session registers a Will with the next bdSeq. This is how Sparkplug 3.0 has an edge node disconnect when its primary host goes away.
  - **Stop.** A graceful stop publishes NDEATH.
- **Host** (`afterInbound`, so messages dropped by `session_death` do not count):
  - Tracks born nodes and devices.
  - Sends a rebirth NCMD in these cases:
    - DBIRTH or NDATA from a node without an NBIRTH;
    - DDATA from an unknown node or device;
    - `sparkplug.unknown`;
    - a `sparkplug.seq_gap` that no `seq_ok` cancels within `reorderTimeout`.
  - Rebirth requests are rate-limited per node by `minInterval` and published with `api.publishRaw`.
  - After a restart every node is unknown, so the first data from each node asks for a rebirth.
- **Status:**
  - Edge: `{connected, hostOnline, nodeBorn, generation, devices, counters}`.
  - Host: `{nodes, pendingReorder, counters: {requests, suppressed}, recent}`.

### `session_death`

**Roles:** host, edge. Handles the birth/death sequence number `bdSeq` and the NDEATH Will.

```yaml
session_death:
  metric: bdSeq
  modulus: 256
  route: ndeath                 # edge: outbound route rendered as the Will
  qos: 1                        # edge: Will QoS
  retain: false                 # edge: Will retain
  reconnectIfWillStale: false   # edge: reconnect when the Will was set while already connected (shared connection)
  validate: true                # host: drop an NDEATH whose bdSeq differs from the NBIRTH's (false in NF legacy)
  acceptUnknown: true           # host: accept an NDEATH for a node with no known birth
  scopeAttrs: {group: sparkplug_group, node: edge_node_id, device: device_id}
  storeKey: session_death
```

- **Edge:**
  - **Will.** Before each connect, the engine calls `willMessage()`. The epoch moves to the next value when the previous one was used by a session, and always on process start, so failed connect attempts do not skip numbers. The NDEATH route is then rendered (dry run) and returned as the Will.
  - **Same value in the NBIRTH.** The epoch is in `session.epoch`, so the NBIRTH published after that connect carries the bdSeq of the registered Will.
  - **Rebirth.** An NCMD rebirth stays in the session and keeps the bdSeq.
  - **Persistence.** The epoch is persisted, so a restart continues the sequence.
- **Host:**
  - `afterInbound` records the NBIRTH bdSeq per node. Values are compared as strings, so a UInt64 that decodes as a string and an Int64 that decodes as a number both match.
  - `beforeInbound` returns `{drop: true}` for an NDEATH with another bdSeq, since a late Will from an older session must not mark a live node offline.
  - For a valid NDEATH (or a DDEATH), it sets `deathScope` to the uuids of the node's (device's) points. It finds them by attribute (`scopeAttrs`) in the integration's persisted point registry (store key `points`), which works after restarts. When the registry has no points, it uses a captures scope instead.
  - **Store:** `{epoch}` (edge), `{births: {"<group>/<node>": bdSeq}}` (host).

### `host_state`

**Roles:** host, edge. Handles the Sparkplug 3.0 primary host `STATE` topic.

```yaml
host_state:
  hostId: "{{ params.host_id }}"   # host: our id; edge: the primary host to follow ("" = none)
  namespace: spBv1.0
  event: sparkplug.state           # fed by a `kind: event` route on spBv1.0/STATE/{host}
  qos: 1
  retain: true
  publishOnStop: true              # host: publish offline on a graceful stop
  onHostOffline: keep              # edge: keep | release | release_after:<duration>
  storeKey: host_state             # edge: seed-only {online, timestamp}
```

- **Host:**
  - **Will.** `spBv1.0/STATE/<hostId>` = `{"online":false,"timestamp":T}`, retained, QoS 1. T is fixed when the Will is registered.
  - **Online.** After connect it publishes `{"online":true,"timestamp":T}`, retained.
  - **Own STATE set offline.** If its own STATE topic says offline while it is connected (a late Will), it republishes online with a newer timestamp.
  - **Stop.** It publishes offline.
  - Nothing is published when `hostId` is empty.
- **Edge:**
  - **Following the primary.** Only STATE for `hostId` counts, and messages older than the last accepted timestamp are ignored. The 2.2 `ONLINE`/`OFFLINE` strings are accepted too.
  - **Transitions** emit `host.online` / `host.offline`. An initial offline is flagged `initial: true`.
  - **Write lifetime follows the primary.** `release` emits `writeback.release`, which releases every held write (the operator kill switch is not touched, and new writes from the next primary are accepted). `release_after:<d>` waits first, and the wait is cancelled if the host returns.
  - **After a disconnect** the primary is unknown until the retained STATE arrives again. `birth_certificates` waits for it.
- **Vars:**
  - Host: `host: {id, role, online, timestamp}`.
  - Edge: `host: {id, role, primary_online, timestamp}`.

---

## UDMI behaviors

<!-- UDMI: owned by the udmi agent. Fill in options for each behavior below.
     Integration points with engine behaviors: consume `writeback.state` (value_state / status / etag for the
     device state document), consume `document.patch` (backend config patches from outbound_writes), and emit
     `config.rates` from config_apply (sample_rate_sec / sample_limit_sec). -->

### `document`

**Roles:** host, edge. Full-document topics: a document is always published whole, never as a patch. Each document is kept per key (normally the device) and runs in one of two modes.

- **Route mode** (`route:`) — the document is rendered by an outbound route, once per group key. UDMI device `state` uses it: the behavior decides **when** to publish (coalesced, at most once per `minInterval`, republished on connect and on the listed events), and the route template decides **what**. The route sees the stored document for its key as `document` (empty unless set or patched) and `event = {document, key, reason, reasons}`.
- **Topic mode** (`topic:`) — the behavior stores the document and publishes it with `api.publishRaw` (no outbound route, so the host role can use it). The UDMI backend `config` uses it: `document.patch` events from `outbound_writes` are merged into the stored document and the whole document is republished, retained. Set `validate:` (a rule-set name listed in validation rules' `routes`, `true` for every rule, or a list) to run the definition's validation rules on each published document, honoring the integration's `validate: warn|drop|off`.

```yaml
document:
  documents:
    state:                         # route mode (UDMI edge)
      route: state
      minInterval: 1s              # ≥ 1 s between two publishes of one key (default 1s)
      debounce: 0s                 # extra coalescing window after a trigger
      onConnect: true              # republish every key after each (re)connect
      onStart: false               # publish every key at start when already connected
      interval: "{{ params.state_interval }}"   # periodic republish (duration, or a template giving ms); default off
      onChange: false              # on point updates, re-render the key and publish if the payload changed
      changeWindow: 500ms          # onChange: collect updates this long, then re-render each changed key once
      ignore: [timestamp]          # onChange: keys ignored when comparing
      on:                          # events that republish
        config.applied: "{{ event.gateway ? '' : event.device }}"   # map form: key template ('' = skip, '*' = all keys)
        writeback.state: "{{ event.device }}"
      # list form: on: [config.applied, writeback.state]  → key from data.key | data.device | data.group, else every key
    config:                        # topic mode (UDMI host)
      topic: "/r/{{ point.attrs.udmi_registry }}/d/{{ point.attrs.udmi_device_id }}/config"
      codec: j
      qos: 1
      retain: true
      minInterval: 0s
      initial: {}                  # content of a new document
      base: {}                     # template merged UNDER the stored document at publish time
      stamp: {version: "1.5.2", timestamp: "{{ $ts(now) }}"}   # template merged OVER it
      pruneEmpty: false            # drop objects left empty by $delete
      persist: true
  patchEvent: document.patch
  storeKey: document
```

- **Keys** of a route-mode document are the route's current groups plus any stored keys; topic-mode keys are the stored ones (`document.patch` `key`, i.e. `roles.host.writes.group`).
- **Patches:** objects merge key by key, scalars and arrays replace, and `$delete` (the template `DELETE` sentinel, or the literal string) removes a key. UDMI relinquish: `set_value: "{{ w.relinquish ? '$delete' : w.value }}"`.
- **Topic templates** are rendered when a document is first created, with `{key, device, document, point, w, writes, params, integration, now}` (`point` = the first write's point), and the topic is stored with the document so connect-time republishes need no write context. `base`/`stamp` are rendered at every publish with `{key, device, document, params, integration, now}`.
- **Rate limit and coalescing:** one slot per (document, key). A trigger inside `minInterval` (or `debounce`) arms one timer; later triggers only add their reason. The slot is reserved when the publish starts, so back-to-back triggers cannot publish twice inside the interval.
- **dryRun:** `beforeRender` only binds `document`; nothing is published or stored.
- **Events consumed:** `document.patch` `{document, key, device, patch, writes}` (from `outbound_writes`), `document.set` `{document, key, doc, topic?}` (replace a document), `document.publish` `{document?, key?}` (force a republish), each document's `on` events, and `points:update` when `onChange` is set.
- **Template helpers:** `$document(name, key)` and the var `documents.<name>.<key>`.
- **Store:** `document` → `{<name>: {<key>: {doc, topic, device, updatedAt, publishedAt}}}`, restored at start.
- **Status:** per document the mode, route, keys (topic, updatedAt, publishedAt) and pending keys; counters `published`, `coalesced`, `patches`, `skipped`, `errors`.

### `config_apply`

**Roles:** edge. Handles UDMI-style device configuration on the inbound routes listed in `routes` (default: every route whose `kind` includes `config`). It runs in `beforeInbound`, so it sees the message before `foreach` and the writes, and in `afterInbound`.

```yaml
config_apply:
  routes: [config]
  device: "{{ t.device }}"                 # device id of a config message
  gateway: "{{ params.device_id }}"        # this device's rates apply to every device
  timestamp: "{{ msg.timestamp }}"         # echoed as last_config
  replays: ignore                          # ignore | apply: an older config, or the same config again
  points: "{{ msg.pointset.points }}"      # configured points (keys = external names)
  hasPointset: "{{ $exists(msg.pointset) }}"
  selection: true                          # adopt the configured points as the authoritative point selection
  extraneous: true                         # configured points the device does not have → invalid status
  setValueKey: set_value                   # write field (Electracom: value), stripped on an etag mismatch
  etag: "{{ msg.pointset.state_etag }}"
  stateRoute: state                        # route whose published payload holds the reference etag
  etagPath: pointset.state_etag
  rates: {sample_rate_sec: "{{ msg.pointset.sample_rate_sec }}", sample_limit_sec: "{{ msg.pointset.sample_limit_sec }}"}
  defaults: {sample_rate_sec: "{{ params.sample_rate_sec }}", sample_limit_sec: "{{ params.sample_limit_sec }}"}   # emitted at start for every device
  rateRoutes: [pointset]                   # routes that get config.rates (default: all)
  logRoute: system                         # route for logentries (UDMI events/system); null = none
  minLogLevel: "{{ msg.system.min_loglevel }}"
  defaultMinLogLevel: 300
  logEvent: config.log
  appliedEvent: config.applied
  prune: true                              # forget devices not exported, after each point selection
  maxDevices: 1000                         # most device records kept
```

Per config message:

1. Logs `system.config.receive` (DEBUG 100).
2. **Parses** the payload. The route should use a `text` codec so that a broken document reaches the behavior; an already-decoded object (json codec) is accepted too. On failure it logs `system.config.parse` at ERROR (500), **keeps the last good config**, and returns `{drop: true}`, so no write is applied and nothing is relinquished. On success it logs `system.config.parse` (DEBUG) and replaces `msg` with the parsed object (`vars.msg`; the original is also bound as `config`).
2b. **Replays:** a config whose `timestamp` is older than the device's `last_config` (one that arrives late), or the same config again (same or older timestamp and identical content: a retained config or a session redelivered after a reconnect or restart) is ignored. A config with the same timestamp but different content is a new config and applies. An ignored config gives `{drop: true, reason}`, a NOTICE entry, `counters.replays`, and `preview` reports it as an `E_DROPPED` error. Its writes are not made again, so a write already released by its lifetime or by a local override stays released. A config without a parsable timestamp always applies; `replays: apply` turns the check off.
3. **Records** per device: `last_config` (the config's `timestamp`, not the receive time), `accepted` (when the bridge applied it; `$udmiConfigReceived(device)`, ms), `min_loglevel`, the point selection, and the rates.
4. **Rates:** emits `config.rates` once per `rateRoutes` entry: `{route, device, group, sample_rate_sec, sample_limit_sec, full_every, min_interval, reset}` (`full_every` = `sample_rate_sec`, `min_interval` = `sample_limit_sec`, seconds). A device config without rates sends `{reset: true}`, which falls back to the global rates. The gateway's config (`gateway`) applies to every device and never resets. `defaults` are emitted for every device at start, and persisted per-device rates are re-emitted at start. List `config_apply` after `scheduler`.
5. **Point selection:** once a config has a `pointset` block, exactly its `points` are selected (an empty or missing `points` selects nothing, as in `src/udmi`); a config without `pointset` selects everything. `selection: false` disables this (Electracom, whose configs only carry setpoints).
6. **state_etag:** the etag of the last `stateRoute` message published for the device is captured in `afterPublish`. When a config carries a different `state_etag`, every `set_value` (`setValueKey`) is stripped from the message, `vars.fullDocument = false` stops `writeback` from relinquishing absent points, the points get `value_state: invalid` with "state_etag mismatch (config X, current Y)", and a WARNING entry is logged. Before any state was published every etag is accepted.
7. **Extraneous points:** configured names that are not among the device's exported points get `{status: {category: pointset.point.invalid, level: 500, message: "point X is not present on this device"}}`. A new config replaces all statuses of the device.
8. `afterInbound` logs `system.config.apply` (NOTICE 300; plus a WARNING listing the route errors, if any), publishes the entries at or above `min_loglevel` through `logRoute` as `event.logentries` (`api.publish(logRoute, {group: {key: device, device}, trigger: 'event', event: {device, logentries}})`), emits `config.log` `{device, logentries, published}` and then `config.applied` `{device, last_config, gateway}`.

`set_value_expiry` is not handled here: the protocol's `writePolicy.lifetime` reads it (`"{{ msg.pointset.set_value_expiry ? … }}"`), and `writeback` refuses an expiry in the past as `invalid`.

**dryRun** (preview): the message is parsed and `vars` are returned, but nothing is recorded, emitted or published.

**Template helpers** (`functions()`):

| Function | Returns |
|---|---|
| `$udmiSelected(device, name)` | true when the point is selected (always true without a config, or with `selection: false`) |
| `$udmiLastConfig(device)` | the last good config's `timestamp` string, or undefined |
| `$udmiConfigReceived(device)` | when the bridge applied the last good config (epoch ms), or undefined |
| `$udmiPointStatus(device, name)` | `{value_state?, status}` set by this behavior (etag mismatch, extraneous), or undefined. Templates merge it over `$wbValueState` / `$wbStatus` |
| `$udmiExtraneous(device)` | `{name: {status}}` for configured points the device does not have, for `$merge` into `state.pointset.points` |
| `$udmiConfig(device)` | the last good config |

Var `configs` = `{<device>: {last_config, min_loglevel, points, rates}}`.

**Store:** `config_apply` → `{devices: {<device>: {config, last_config, received, min_loglevel, points, rates, etag, statuses}}}`. **Status:** per device last_config, point count, rates, etag and invalid points; counters (`received`, `parsed`, `parseErrors`, `applied`, `etagMismatches`, `extraneous`, `logs`, `pruned`); the last 20 log entries.

**Forgetting devices that are not ours:** a config route that is not limited to known devices (or state written before it was) records every device that sends config, which on a shared or public broker can be thousands. With `prune` on (the default), after each point selection (the first one at start, then every reselect) the records of devices this integration does not export are dropped; the gateway is kept. Nothing is dropped while the selection has no points, so a start with NF unreachable loses nothing. `maxDevices` caps the records at every save: past it, the non-exported devices that sent config longest ago go first; exported devices and the gateway are always kept. A device dropped and later exported again starts without a `last_config`, so its retained config applies once more.

#### How the UDMI definitions use these

- **Edge (`protocols/udmi.yaml`):** `scheduler` → `pinned_names` → `writeback {fullDocument: [config]}` → `config_apply` → `document {state, gateway_state}`. The `config` route (`text` codec, `kind: [config, write]`) maps `pointset.points.<name>.set_value` to writes. `state` merges `$udmiExtraneous`, `writeback` value states and `config_apply` statuses, and carries `state_etag: $wbEtag(device)`; `config_apply` captures that etag when the state is published.
- **Host:** `outbound_writes` renders `roles.host.writes.patch` (`pointset.points.<udmi_point_name>.set_value`, `$delete` on relinquish, `set_value_expiry` from the command expiry) and emits `document.patch`; `document` keeps the config per `registry/device` and republishes it retained. The device's `state` is ingested twice: `state` (kind metadata: `udmi_units` and NF units) and `state_ack` (kind ack: one `write.ack` event per point with a `value_state`, which `outbound_writes` uses to confirm or fail the write).
