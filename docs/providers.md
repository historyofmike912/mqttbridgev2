# Broker providers

A connection profile (`local/connections/<id>.json`) names a **provider preset**:

`generic` · `aws-iot` · `azure-iot-hub` · `azure-event-grid` · `clearblade` · `hivemq` · `emqx`

A preset does four things:

1. It fills in **defaults**.
2. It **locks** fields the provider does not allow, with a reason. Locked values win over what the profile says, and the engine logs and reports them as `locks` in `admin status`.
3. It **derives** credentials and identifiers: SAS tokens, JWTs, SigV4 URLs, client ids, usernames.
4. It applies a **topic policy** and the provider's limits: maximum QoS, retain, payload size, subscriptions.

The source is `lib/connection/presets/<id>.js`, and the full field list with descriptions is `lib/connection/profile.schema.json`. Every secret field takes either an inline string (not recommended) or `{"secretRef": "<path under local/secrets/>"}`. See `AGENTS.md` §1 for the caveats on secrets.

Common fields for every provider:

| Field | Default | Notes |
|---|---|---|
| `protocolVersion` | `3.1.1` (preset may differ) | `"3.1.1"` or `"5"` |
| `transport` | `tls` | `tcp` (1883), `tls` (8883), `ws` (80), `wss` (443). Default ports in brackets. |
| `host`, `port`, `path` | — / by transport / `/mqtt` | `path` is for WebSocket only |
| `servers` | — | Failover list `[{host, port}]` |
| `clientId` | `nf-bridge-<profile id>` | Must be unique on the broker. Use a literal or `{{ conn.id }}` (see `AGENTS.md` §3.2). |
| `keepalive`, `clean`, `sessionExpirySec` | 60, true, — | `sessionExpirySec` is MQTT 5 only |
| `tls.ca` / `cert` / `key` / `passphrase` / `pfx` | — | Secrets |
| `tls.servername`, `tls.alpn`, `tls.minVersion` | host / — / — | SNI, ALPN, minimum TLS version |
| `tls.insecureSkipVerify` | **false** | Testing only |
| `will` | — | `{topic, payload, qos, retain, delayIntervalSec}`. Behaviors (Sparkplug NDEATH) set their own. |
| `publish.qos` / `retain` / `maxPayloadBytes` / `maxInflight` | 1 / false / preset limit / 100 | Defaults for routes that do not set `qos`/`retain`. The default is clamped to the provider maximum, but a route that asks for a higher QoS is refused (`E_CONSTRAINT`). |
| `reconnect` | `initialDelayMs` 1000, `maxDelayMs` 120000, `multiplier` 2, `jitter` 0.2, `authFailureDelayMs` 60000, `refreshRatio` 0.8 | One exponential backoff serves network failures, auth failures and credential refresh. Credentials are refreshed at about 80% of their TTL. |
| `proxy.socks` | — | `socks5://host:port` for `tcp`/`tls` |

Diagnose with `admin test-connection {"connection": "<id>"}`. It runs DNS → TCP → TLS → CONNACK → SUBACK → echo. The provider-specific behaviour of the last two stages is noted below.

---

## generic: any MQTT broker (Mosquitto, an on-prem EMQX/HiveMQ, a customer broker)

`authMode`:

| Mode | Fields |
|---|---|
| `none` | — |
| `password` | `username`, `password` |
| `x509` | `tls.cert` + `tls.key` (or `tls.pfx`); optional `username`/`password` |
| `jwt` | `jwt: {privateKey \| token, algorithm, ttlSec, claims, header, sendAs: password\|username, passphrase}`. Tokens are signed here and refreshed before `exp`. |
| `enhanced` | MQTT 5 only. `enhancedAuth: {method, data}` |

When `authMode` is omitted, it is inferred from the fields that are present.

```json
{"id": "site-broker", "provider": "generic", "protocolVersion": "5", "transport": "tls",
 "host": "mqtt.example.com", "port": 8883, "clientId": "nf-site-a",
 "username": "nf", "password": {"secretRef": "site-broker/password"},
 "tls": {"ca": {"secretRef": "site-broker/ca.pem"}}}
```

Limits: none beyond the broker's own. Topics are free.

---

## aws-iot: AWS IoT Core

**What to create in AWS:**
1. A **Thing**.
2. A **certificate** for it (activate it, and download the certificate and private key).
3. An **IoT policy** attached to the certificate that allows:
   - `iot:Connect` on `client/<clientId>`;
   - `iot:Publish` / `iot:Receive` on `topic/<your topics>`;
   - `iot:Subscribe` on `topicfilter/<filters>`.
4. Find the data endpoint: `aws iot describe-endpoint --endpoint-type iot:Data-ATS`.

| Field | Value |
|---|---|
| `aws.endpoint` | `abc123-ats.iot.us-east-1.amazonaws.com` (required) |
| `aws.region` | Inferred from the endpoint |
| `aws.authMode` | `x509-8883` (default) \| `x509-443-alpn` \| `custom-auth` \| `sigv4-wss` |
| `tls.cert`, `tls.key` | The device certificate and key (x509 modes) |
| `tls.ca` | Usually not needed (Amazon Root CA 1 is a public root) |
| `aws.customAuth` | `{authorizerName, tokenKeyName, token, signingKey, username, password}` |
| `aws.sigv4` | `{accessKeyId, secretAccessKey, sessionToken, expiration, refreshIntervalSec, urlExpiresSec}`. Falls back to the `AWS_*` environment variables. |

Locks by mode:

| Mode | Transport | Port | Other |
|---|---|---|---|
| `x509-8883` | tls | 8883 | |
| `x509-443-alpn` | tls | 443 | ALPN `x-amzn-mqtt-ca`. Use it when the site only allows 443. |
| `custom-auth` | tls | 443 | ALPN `mqtt`. The username carries `x-amz-customauthorizer-*` query parameters. |
| `sigv4-wss` | wss | 443 | Path `/mqtt`. The presigned URL is regenerated on each connect, and temporary credentials are re-read. |

In every mode, keepalive is locked to 30–1200 s.

**Limits:**
- QoS ≤ 1 (no QoS 2).
- Payloads ≤ 128 KiB.
- ≤ 50 subscriptions per connection.
- Topics: ≤ 256 bytes and ≤ 7 slashes. `$aws/…` is reserved, except the documented `$aws/things|rules|…` prefixes. These are checked before publishing and raise `E_TOPIC_POLICY`.

**Gotchas:**
- The policy's client-id resource must match `clientId` exactly. Otherwise CONNACK fails as "not authorized", or the connection is closed with no CONNACK at all.
- AWS drops a connection that publishes or subscribes outside its policy, which looks like a reconnect loop. Check the policy before you suspect the network.
- Protocols that ask for QoS 2 fail validation against this preset.

---

## azure-iot-hub: Azure IoT Hub

**What to create in Azure:**
1. An IoT Hub.
2. A **device identity**, or a module identity. Its auth is either symmetric key (SAS) or X.509.
3. Copy the device **connection string** (`HostName=…;DeviceId=…;SharedAccessKey=…`).

| Field | Value |
|---|---|
| `azureIotHub.connectionString` | A secret. The fields below override its parts. |
| `azureIotHub.hostName`, `deviceId`, `moduleId` | Instead of a connection string |
| `azureIotHub.sharedAccessKey` | A secret (SAS mode) |
| `azureIotHub.authMode` | `sas` (default) \| `x509` (`tls.cert`/`tls.key`) |
| `azureIotHub.transport` | `mqtt` (TLS 8883, default) \| `wss` (443, `/$iothub/websocket`) |
| `azureIotHub.sasTtlSec` | 3600. A new token is generated and the client reconnects before expiry. |
| `azureIotHub.gatewayHostName` | Connect through an IoT Edge gateway |
| `azureIotHub.topicProperty` | `topic`: the message property that carries the logical topic |

Locks:
- MQTT **3.1.1 only**, TLS, port 8883 or 443.
- QoS ≤ 1, no retain (including the Will).
- `clientId` = the device id (or `deviceId/moduleId`). `username` = `{hub}/{deviceId}/?api-version=2021-04-12`. Both are derived.

**Topic policy: fixed.**
- IoT Hub accepts device-to-cloud messages only on `devices/{id}/messages/events/{propertyBag}`. The app publishes your protocol's *logical* topic there, carried in the property bag as `topic=<logical topic>`, plus `$.ct`/`$.ce`. Route on it in IoT Hub message routing with `$topic` or the app property `topic`.
- Inbound (cloud-to-device) messages arrive on `devices/{id}/messages/devicebound/#`. Their `topic` property becomes the logical topic, so the protocol's inbound routes still match.
- Raw `$iothub/…` twin and method topics pass through.

**Limits:** payloads ≤ 256 KiB, ≤ 5 subscriptions.

**Gotchas:**
- `test-connection` skips the echo stage, because IoT Hub never routes D2C messages back to the device.
- One device identity allows one connection. `test-connection` and the engine kick each other off.
- QoS 2 publishes make the hub close the connection. The lock prevents them.
- Retained messages and wildcard subscriptions are not supported. Protocols that need `retain` (UDMI host config documents, Sparkplug STATE) do not work on IoT Hub.

---

## azure-event-grid: Azure Event Grid namespace (MQTT broker)

**What to create in Azure:**
1. An Event Grid **namespace** with the MQTT broker enabled.
2. **Clients**, each with an authentication name and a certificate thumbprint or subject.
3. **Client groups**.
4. **Topic spaces** with templates, for example `site-a/#`.
5. **Permission bindings**: publisher and subscriber.

For JWT auth, configure Entra ID or a custom JWT issuer on the namespace.

| Field | Value |
|---|---|
| `eventGrid.hostname` | `myns.westeurope-1.ts.eventgrid.azure.net` (required) |
| `eventGrid.authMode` | `x509` (default) \| `entra-jwt` \| `custom-jwt` \| `webhook` |
| `eventGrid.authenticationName` | Sent as the username for x509. Defaults to `clientId`. |
| `tls.cert`, `tls.key` | x509 mode |
| `eventGrid.entra` | `{tenantId, clientId, clientSecret, scope, authorityHost}` or `{token}`. Client-credentials flow, refreshed before expiry. |
| `eventGrid.customJwt` | A JWT block (sign here, or `token`) |
| `username`, `password` | Webhook mode |

Locks:
- TLS or WSS (443, `/mqtt`), port 8883 or 443.
- QoS ≤ 1.
- Keepalive ≤ 1160 s.
- No CONNECT user properties.
- `entra-jwt` and `custom-jwt` need **MQTT 5**. They use enhanced auth: `OAUTH2-JWT` / `CUSTOM-JWT`.

**Limits:** payloads ≤ 512 KiB. Topics must fall inside the client's topic spaces.

**Gotchas:**
- Retain is allowed.
- A publish or subscribe outside the bound topic spaces is refused (SUBACK 0x87 / PUBACK not authorized). Map your protocol's topics to topic-space templates.

---

## clearblade: ClearBlade IoT Core (the Google Cloud IoT Core replacement)

**What to create in ClearBlade:**
1. A **registry** in a region.
2. A **device** with a public key: RS256 or ES256, generated from a key pair you keep.

Upload the public key. The private key goes into `local/secrets/`.

| Field | Value |
|---|---|
| `clearblade.projectId` | Project id. It is also the JWT `aud`. |
| `clearblade.region` | `us-central1` (default) |
| `clearblade.registryId`, `deviceId` | Required |
| `clearblade.privateKey` | A secret, PEM |
| `clearblade.algorithm` | `RS256` (default) \| `ES256` |
| `clearblade.jwtTtlSec` | 3600 (≤ 24 h). A new JWT is signed on every reconnect and before expiry. |
| `clearblade.endpoint` | `regional` → `{region}-mqtt.clearblade.com`, or `lts` → `mqtt.2030.ltsapis.goog` |

Locks:
- MQTT 3.1.1, TLS on 8883 or 443.
- `username: unused`.
- `clientId` = `projects/{project}/locations/{region}/registries/{registry}/devices/{device}`.
- QoS ≤ 1, no retain.

**Topic policy: templated.** Publishes are allowed only to:
- `/devices/{id}/events[/subfolder]`
- `/devices/{id}/state`
- `/devices/{id}/attach` and `/devices/{id}/detach`

Subscriptions are allowed only to:
- `/devices/{id}/config`
- `/devices/{id}/commands/#`
- `/devices/{id}/errors`

This is the UDMI cloud form. A gateway may publish for bound devices.

**Limits:** payloads ≤ 256 KiB.

**Gotchas:**
- `test-connection` subscribes to `/devices/<id>/commands/#` and skips the echo stage.
- A clock that is off by more than a few minutes makes JWTs invalid, which shows up as CONNACK 5 / not authorized. Check the site's NTP.

---

## hivemq: HiveMQ Cloud

**What to create:** a HiveMQ Cloud cluster, then under *Access Management*, **credentials** (a username and password) with publish and subscribe permissions.

| Field | Value |
|---|---|
| `host` | The cluster URL, e.g. `abc123.s1.eu.hivemq.cloud` (required) |
| `transport` | `tls` (8883) or `wss` (8884, `/mqtt`) |
| `username`, `password` | Required |

Locks: TLS only, on the port above. Defaults to MQTT 5.

**Limits:** QoS up to 2, retain allowed. The plan's own message-size limits apply.

**Gotchas:**
- HiveMQ Cloud requires SNI. It is sent automatically from `host`, so do not connect by IP.
- Serverless (free) clusters have connection and throughput quotas.

---

## emqx: EMQX Cloud

**What to create:** a deployment (Serverless or Dedicated), then under *Authentication*, a **username/password**, or JWT authentication configured on the deployment. Add ACLs for your topics.

| Field | Value |
|---|---|
| `host` | The deployment address (required) |
| `emqx.deployment` | `dedicated` (default) \| `serverless` |
| `transport` | `tls` (8883) or `wss` (8084, `/mqtt`). Dedicated deployments also allow `tcp`. |
| `authMode` | `password` \| `jwt` (`emqx.jwt`) \| `x509` (dedicated) |
| `tls.ca` | Only for private CAs |

Locks:
- Serverless: TLS/WSS only, password auth only.
- Ports follow the transport.
- Defaults to MQTT 5.

**Limits:** QoS up to 2, retain allowed, payloads ≤ 1 MiB.

**Gotchas:** EMQX ACLs deny a subscription with SUBACK 0x80/0x87. They do not disconnect the client. `test-connection`'s `suback` stage shows this.

---

## Choosing a provider for a protocol

| Protocol | Needs | Works on |
|---|---|---|
| `sparkplug-b` | retained STATE (host), Will, wildcards | generic, HiveMQ, EMQX, Event Grid (MQTT 5), AWS (QoS ≤ 1). **Not** IoT Hub or ClearBlade. |
| `udmi` (edge) | `/r/{registry}/d/{device}/…` topics | generic, HiveMQ, EMQX, Event Grid. For ClearBlade, the topics must use the `/devices/{id}/…` form (use integration `overrides`). |
| `udmi` (host) | retained config documents | Any provider that allows retain |
| `ms-sdlt` | MQTT 3.1.1, QoS ≥ 1, mTLS to the lease provider's broker | generic (see `docs/ms-sdlt-broker.md`) |
| `generic-json` | free topics | anything; on IoT Hub, topics become properties |

`admin validate {"integration": "<id>"}` checks a protocol's `connection` constraints (MQTT version, QoS, retain, providers) against the profile and its preset, and refuses a combination that does not fit.
