# Writing MQTT protocols

MQTT Bridge sends Normal Framework points to MQTT brokers, and brings MQTT data into NF, in whatever topic and payload format a customer needs. That format is a **protocol definition**: a YAML file that says which topics to use, what each message looks like, when to send it, and which commands from the broker may write NF points.

This page explains how to write one. The recommended way is to let an AI agent write it from the customer's spec, and to check the result in the **Editor** tab.

Three objects work together. You only write the first one here:

| Object | What it says | Where it lives |
|---|---|---|
| **Protocol** | *How* to talk: topics, payloads, timing, commands, fixtures | `protocols/` in the repo, or `local/protocols/` on a site |
| **Connection** | *Where* to connect: broker, TLS, credentials | `local/connections/` on a site |
| **Integration** | *What* to send: one protocol, one connection, which points, parameter values | `local/integrations/` on a site |

## The recommended flow

### 1. Collect the spec

Before anyone writes YAML, get these from the customer:

- **Every message, in both directions:** the topic and a real sample payload. "We send telemetry" is not enough; a sample message is.
- **When each message is sent:** on an interval, on change, as a heartbeat, on request.
- **The rules:** numbers only, timestamp format and time zone, which characters names may contain, what `null` means in a command, and so on.
- **Commands, if any:** which points the broker may write, and what should happen when the broker disconnects or someone changes the value locally.

### 2. Ask an agent to write it

Open the repo in an agent that reads `AGENTS.md` files (Claude Code, for example). The agent then follows [`protocols/AGENTS.md`](https://github.com/normalframework/nf-mqtt-bridge/blob/main/protocols/AGENTS.md), the guide written for exactly this job: which template to start from, how to write fixtures, the recipes and the common mistakes.

Give it the spec and this prompt:

> Write an MQTT Bridge protocol for the attached spec. Follow `protocols/AGENTS.md`: start from the closest template, turn every example in the spec into a fixture first, then write the routes until `npx nf-mqtt-bridge validate` and `npx nf-mqtt-bridge fixtures` pass. Save it as `protocols/examples/<id>.yaml`. Tell me which parts of the spec you could not express, and any assumptions you made.

**Fixtures come first.** A fixture is a sample input with the message the spec expects, written into the protocol file. Each one is a test: it fails when the protocol produces anything else. Because the expectations are copied from the spec's own examples, passing fixtures mean the protocol matches the spec.

### 3. Review what the agent reports

- Read the list of things it could not express and the assumptions it made. Ask the customer about each one rather than guessing.
- Check that every message in the spec has a fixture.
- Change one expected value in a fixture and check that the fixture fails. A fixture that cannot fail tests nothing.

### 4. Check it in the Editor

Open the MQTT Bridge app on the site, go to the **Editor** tab and paste the YAML. You see straight away whether it is valid, whether the fixtures pass, and what each route sends ([The Editor tab](#the-editor-tab) below).

An agent working on a site through the NF MCP server does the same with the admin action `check-draft {"content": "<the YAML>"}`. It returns the same errors, fixture results and output, and saves nothing (`AGENTS.md` §2.3).

### 5. Save it and try it on real points

1. **Save to library** in the Editor. The protocol is stored in `local/protocols/` on the site, which survives app upgrades.
2. Create the integration **disabled**, pointing at the new protocol (Integrations tab).
3. **Preview** it: the Preview tab renders the real messages from live point values without publishing anything. Compare one message per route with the spec.
4. Enable the integration. Integrations pick up saved protocols on the next reload.

A protocol that more sites will need goes into the repo instead, under `protocols/examples/`, through a pull request. The tests then check its fixtures on every change.

## The Editor tab

The Editor is where a protocol is written, changed or checked by hand.

**Opening a draft.** **New** starts from a template, a protocol from the library, or a small blank example. On the Protocols tab, **Edit** opens a saved local protocol, and **Edit a copy** opens a bundled or example protocol as a copy with its own id (for example `hvac-custom`), so the original is never replaced. You can also paste YAML into the editor.

**Checking as you type.** About a second after you stop typing, the right side updates:

| Panel | Shows |
|---|---|
| **Problems** | Errors (the definition cannot be used), failing fixtures and warnings, each with its line. Click the line to jump to it; the line is also marked in the editor. |
| **Fixtures** | Which fixtures pass. A failing one shows why, for example `payload.state: expected 76, got 75`, and what it produced. Fixtures marked *inherited* come from the protocol this one `extends`. |
| **Output** | What each fixture produces: the topic, QoS, retain flag and payload of each message, or the NF writes a command makes. |

Warnings point out routes without a fixture, and an id and version that already exist in the library.

**Keys.** Tab and Shift+Tab indent and unindent the selected lines (YAML uses spaces). Enter keeps the indentation, and indents one more level after a line ending in `:`. Ctrl+S saves.

**Saving.** **Save to library** stores the draft as `local/protocols/<id>-<version>.yaml`.

- A draft with errors is not saved: integrations could not use it.
- A draft with the id and version of a bundled or example protocol is not saved, because it would replace that protocol for every integration that uses it. Change `metadata.id` first.
- If fixtures fail, or the draft replaces a saved version, the Editor asks before saving. To keep the old version, increase `metadata.version` instead.

**Your draft is kept in this browser** until you save it, so leaving the tab or reloading the page does not lose it. It is not shared with other people or other computers: use the download button to pass a draft on.

## Writing one by hand

Start from the protocol closest to what the customer wants, open it with **Edit a copy**, and change it until the fixtures match the spec:

| The customer wants | Start from |
|---|---|
| A JSON message per device with a map of points | `smart-building` |
| An array of readings, fixed interval, numbers only | `energy-meter` |
| A pointset per device, plus setpoint writes | `hvac` |
| One topic per point, retained, with `…/set` commands | `lighting-control` |
| Metrics with per-value time and quality, change of value, heartbeat | `industrial-equipment` |
| A nested location object, rounding, DBO units | `environmental-sensor` |
| Ingesting arbitrary JSON into NF | `generic-json` |
| UDMI with project differences | `udmi-electracom` (it `extends: udmi`) |
| Sparkplug B | `sparkplug-b`, used as it is |

[`protocols/AGENTS.md`](https://github.com/normalframework/nf-mqtt-bridge/blob/main/protocols/AGENTS.md) has a complete annotated example and recipes for topics, payloads, values, timing and commands. It is written for agents, and reads just as well for people.

## Reference

- [Protocol format](protocol-format.md): every field of a protocol definition.
- [Templates](templates.md): the `{{ … }}` expressions and the function library.
- [Behaviors](behaviors.md): scheduling, writeback, Sparkplug, UDMI and their options.
- [Providers](providers.md): broker presets (any MQTT broker, AWS IoT Core, Azure IoT Hub and Event Grid, ClearBlade, HiveMQ Cloud, EMQX Cloud).
- [Internals](internals.md): config files and the admin hook contract.
- [`AGENTS.md`](https://github.com/normalframework/nf-mqtt-bridge/blob/main/AGENTS.md): configuring the app on a site through the NF MCP server.
