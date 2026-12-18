# Live end-to-end test

`live.test.js` exercises the real app on a real NF. Everything goes through the NF REST API, exactly as the UI and agents do:

1. **Install or update the app**: from a git URL (`POST /api/v1/apps`, or `PUT …/upgrade`), or by writing the repo's files through the files API. Then wait for the `admin` and `engine` hooks, and for the engine to answer `status`.
2. **Import the test protocol** `e2e-live`: `admin validate`, `import-protocol`, `fixtures`, `list-protocols`.
3. **Configure through the files API**: `local/connections/<run>-broker.json`, `local/integrations/<run>-host.json`, then `admin test-connection`, `validate {integration}` and `reload`.
4. **Host ingest:** the test publishes `<run>/in/DEV1`, and the points `DEV1/sp` and `DEV1/zat` appear on layer `mqtt` with their values.
5. **Edge export:** a second integration exports those points, and `<run>/out/DEV1` arrives at the broker. `admin preview` renders the same message.
6. **Writes, two paths:**
   - an MQTT command `<run>/cmd/DEV1/sp` goes through the command service, then the app's layer driver (`127.0.0.1:47071`), and comes out as `<run>/set/DEV1`;
   - a direct command-service write to `DEV1/sp` comes out as `<run>/set/DEV1`.
7. **Clean up:** the test's integration and connection files are deleted, then `reload`. Set `NF_E2E_KEEP=1` to keep them.

Every admin call is a StartHook on the `admin` hook with `{action, json}` args, polled through `GET …/hooks/{id}/results?pid=` (`docs/internals.md`, "Admin hook contract").

The suite **skips** unless `NF_URL` is set. One offline test always runs: it validates the test protocol and runs its fixtures, so a live run never fails on a protocol mistake.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `NF_URL` | — (required) | NF base URL, e.g. `http://localhost:8080` |
| `NF_TOKEN` | — | Bearer token, for sites with auth |
| `NF_APP_ID` | `nf-mqtt-bridge-e2e` | App id to install into or use |
| `NF_APP_GIT_URL` | — | Create or upgrade the app from this URL |
| `NF_GIT_TOKEN` | — | Git token for the private repo |
| `NF_APP_INSTALL` | `git` when `NF_APP_GIT_URL` is set, else `auto` | `git` \| `files` \| `existing` \| `auto` (use the existing app, else write the files) |
| `MQTT_URL` | `mqtt://127.0.0.1:1883` | The broker as seen from **this machine** |
| `NF_MQTT_HOST` / `NF_MQTT_PORT` | taken from `MQTT_URL` | The broker as seen from **NF** |
| `NF_MQTT_TRANSPORT` | `tcp` | `tcp` or `tls` |
| `NF_E2E_KEEP` | — | `1` keeps the test's config files |

All topics are prefixed with a random run id (`e2eXXXXXX`), so runs do not interfere with each other or with real traffic.

## Local NF in Docker

```sh
docker login normalframework.azurecr.io           # NF images need registry access
docker compose -f test/e2e/docker-compose.yml --profile nf up -d
# wait for http://localhost:8080 to answer, then:
NF_URL=http://localhost:8080 \
NF_APP_GIT_URL=https://github.com/normalframework/nf-mqtt-bridge.git NF_GIT_TOKEN=ghp_… \
npm run test:e2e:live
docker compose -f test/e2e/docker-compose.yml --profile nf down -v
```

The compose file follows nf-sdk's `docker-compose-3.x-local.yml`:
- `nf-full:${NF_TAG:-3.10}` in host network mode, API on `PORT=8080`;
- Normal's redis on 6379;
- `eclipse-mosquitto:2` on 1883, plus WebSocket on 9001, anonymous (`mosquitto.conf`).

NF reaches the broker at `127.0.0.1:1883`.

`npm run e2e:up` / `npm run e2e:down` start and stop the broker alone.

## Against a live site (e.g. Meridian)

The broker must be reachable **both** from your machine and from the site. Options:

- **A public test broker.** Fine for a smoke test, because topics carry a random run id and the payloads are synthetic:
  ```sh
  MQTT_URL=mqtt://broker.hivemq.com:1883   # this machine and the site both reach it
  ```
- A broker on your tailnet or VPN that the site can reach: set `NF_MQTT_HOST` to the address the site uses.
- A HiveMQ or EMQX Cloud test deployment over TLS: `MQTT_URL=mqtts://user:pass@host:8883`, `NF_MQTT_TRANSPORT=tls`. Note that the profile the test writes has no credentials, so for an authenticated broker extend the profile in `live.test.js`, or use an anonymous listener.

Then:

```sh
export NF_URL=https://<site-proxy>/http-8080/localhost      # the site's API base URL
export NF_TOKEN=…                                           # an API token with automation + point scopes
export NF_APP_ID=nf-mqtt-bridge-e2e                         # a throwaway app id; do not reuse the production app
export NF_APP_GIT_URL=https://github.com/normalframework/nf-mqtt-bridge.git NF_GIT_TOKEN=ghp_…
export MQTT_URL=mqtt://broker.hivemq.com:1883
npm run test:e2e:live
```

What it leaves behind on the site:
- the `e2e-live` protocol in `local/protocols/`;
- the points `DEV1/sp` and `DEV1/zat` on layer `mqtt` (attribute `integration = e2eXXXXXX-host`);
- the app itself.

To remove all of it:
- delete the app (`manage_app delete_app`);
- delete the points with the MCP `delete_points` tool (query `integration` on layer `mqtt`);
- and, if nothing else uses the `mqtt` layer, delete it too: run `admin cleanup {"confirm": "mqtt"}` before deleting the app.

**Caveats:**
- The `files` install mode (`NF_APP_INSTALL=files`) writes every tracked file through `WriteFile`, then installs dependencies and restarts the app. This path is not live-verified. Prefer `git`.
- The first engine start after an install can take up to two minutes: the hook schedule is one minute, plus `npm install`.
- Use a throwaway `NF_APP_ID` on production sites. The test writes its own integrations and reloads the engine, which briefly restarts the app's other integrations only if their files changed.
