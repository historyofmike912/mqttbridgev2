# Microsoft SDLT: reference broker setup

The DMCE SDLT requirements (V2, 2026-04-01) turn the usual direction around. **Microsoft is the MQTT client** and connects to a broker that the lease provider (LP) hosts. NF does not run that broker. NF publishes to it with the `ms-sdlt` protocol (`protocols/examples/ms-sdlt.yaml`), and Microsoft subscribes to `{SITE}/#`.

```
                 LP network                                  │ internet
 ┌──────┐  mqtt(s), internal listener  ┌──────────┐  :8883 mTLS, TLS 1.2/1.3, IP allow-list
 │  NF  │ ───── publish {SITE}/# ────▶ │  broker  │ ◀──────────── Microsoft SDLT client
 └──────┘  (user nf-publisher)         └──────────┘   subscribe {SITE}/# (read-only)
```

This page covers mosquitto and EMQX, and points to Azure Event Grid as a managed alternative. Requirements are quoted by section number from the SDLT document.

## Requirements checklist

| Requirement | Section | Where it is handled |
|---|---|---|
| Public DNS name or IP, port 8883, `ssl://host:8883/` | 5.2.2, 5.2.3 | broker listener + DNS |
| TLS 1.3 required, 1.2 minimum. No WebSockets, no QUIC | 4.1.2, 5.2.3 | listener TLS options |
| Server certificate from a CA (no self-signed), full chain | 5.2.6 | `certfile` = leaf + intermediates |
| mTLS: verify the client against Microsoft's client CA **and** the subject name | 4.1.7, 5.2.4, 5.2.6 | `require_certificate` / `verify_peer` + ACL keyed on the certificate subject |
| Allow only Microsoft's static IPs | 4.1.6, 5.2.7 | firewall (mosquitto) or listener `access_rules` (EMQX) |
| SNI allow-list entries `<LPName>.telemetry.atlas[test].cih.microsoft.net` | 5.3.1 | see [SNI](#sni) |
| MQTT 3.1 / 3.1.1 only | 5.2.1 | NF profile `protocolVersion: "3.1.1"`. Brokers accept 3.1.1 from Microsoft |
| QoS ≥ 1 | 5.2.5 | `ms-sdlt` publishes QoS 1, and the protocol has `minQos: 1` |
| Read-only for Microsoft | 4.1.3 | ACL: Microsoft may only subscribe |
| Top-level topic per site, `{LEASE_PROVIDER_SITE_NAME}/#` | 5.2.2 | `site_name` parameter (topic root) |
| Every datapoint at least every 60 s | 4.1.5 | `scheduler.max_interval: 55s` heartbeat (`IsIntegrity: 1`) |
| Failover, 99.9 % uptime | 4.1.4 | broker clustering / active-standby (see [Redundancy](#redundancy)) |

Microsoft's client IP ranges (section 4.1.6):

| Production | PPE / test |
|---|---|
| 20.33.104.56/30 | 20.33.26.8/30 |
| 20.157.95.120/30 | 20.47.116.92/30 |
| 104.40.53.158 | 104.42.103.64 |

## Certificates

- **Server:** a certificate from a public CA, or from a private CA that Microsoft agrees to trust, for the broker's public DNS name. Configure the **full chain** (leaf followed by intermediates).
- **Client CA:** Microsoft issues its client certificate from an Azure CA. Download the root and intermediate certificates listed on *Azure Certificate Authority details* (Microsoft Learn), and put **all** of them in one PEM bundle (`ms-client-ca.pem`). Microsoft renews the client certificate every few months, so trust the CA chain and check the **subject**, never the leaf's thumbprint or serial number.
- **Subject check:** CA verification alone would admit any certificate from Azure's public CAs. The broker must also require the subject name that Microsoft gives you (section 4.1.7). Both configurations below map the certificate subject to the MQTT username and grant permissions only to that exact username, so any other subject has no access at all.
- **NF's own credentials:** NF connects to a separate internal listener, using a password or its own client certificate from your private CA. Never let NF share the internet-facing listener's trust store.

## mosquitto (2.x)

`/etc/mosquitto/conf.d/sdlt.conf`:

```conf
per_listener_settings true

# --- Internet-facing listener: Microsoft SDLT only -------------------------
listener 8883 0.0.0.0
protocol mqtt
certfile /etc/mosquitto/certs/server-fullchain.pem
keyfile  /etc/mosquitto/certs/server.key
cafile   /etc/mosquitto/certs/ms-client-ca.pem
require_certificate true
# Map the full certificate subject (RFC 2253 DN) to the username, so the ACL
# below is an exact subject check. (use_identity_as_username maps only the CN.)
use_subject_as_username true
allow_anonymous false
acl_file /etc/mosquitto/sdlt.acl
# TLS: mosquitto allows TLS 1.2 and 1.3 by default (1.0/1.1 are refused).
# To force TLS 1.3 only, uncomment:
# tls_version tlsv1.3
max_qos 1

# --- Internal listener: NF publisher ----------------------------------------
listener 8884 10.0.0.10
protocol mqtt
certfile /etc/mosquitto/certs/server-fullchain.pem
keyfile  /etc/mosquitto/certs/server.key
allow_anonymous false
password_file /etc/mosquitto/passwd        # mosquitto_passwd -c /etc/mosquitto/passwd nf-publisher
acl_file /etc/mosquitto/sdlt.acl

# --- Delivery to Microsoft while it reconnects ------------------------------
persistence true
persistence_location /var/lib/mosquitto/
max_queued_messages 100000
```

`/etc/mosquitto/sdlt.acl`:

```conf
# Microsoft SDLT client: subscribe (read) only, one site tree.
# The user line is the EXACT subject Microsoft gives you, in RFC 2253 order as
# mosquitto prints it (check the broker log on the first connection attempt).
user CN=<LPName>.telemetry.atlas.cih.microsoft.net,O=Microsoft Corporation,L=Redmond,ST=Washington,C=US
topic read LP_SITE/#

# NF publishes the site tree; it never reads it.
user nf-publisher
topic write LP_SITE/#
```

Notes:
- With `per_listener_settings true`, each listener uses its own authentication options. The ACL file is shared, so both users are listed in it.
- In mosquitto, `topic read` allows subscribing and receiving only. Microsoft cannot publish, which gives the read-only "diode" behavior of section 4.1.3.
- **The IP allow-list is not a mosquitto feature.** Enforce it in the host firewall or the cloud security group:

```bash
# nftables: only Microsoft's SDLT ranges (prod + PPE) may reach 8883
nft add table inet sdlt
nft add chain inet sdlt input '{ type filter hook input priority 0; policy accept; }'
nft add set inet sdlt ms '{ type ipv4_addr; flags interval; elements = { 20.33.104.56/30, 20.157.95.120/30, 104.40.53.158, 20.33.26.8/30, 20.47.116.92/30, 104.42.103.64 } }'
nft add rule inet sdlt input tcp dport 8883 ip saddr @ms accept
nft add rule inet sdlt input tcp dport 8883 drop
```

- **Username and password in addition to mTLS** (section 5.2.4 talks about "credentials (username/password)"): `use_subject_as_username` ignores the password Microsoft sends. If a password must be checked as well, use the dynamic-security plugin or `mosquitto-go-auth` with a backend that checks both the certificate subject and the password.

## EMQX (5.x)

`etc/emqx.conf` (HOCON). The same settings can be made in the dashboard.

```hocon
listeners.ssl.sdlt {
  bind = "0.0.0.0:8883"
  max_connections = 1000
  # Microsoft's static IPs only (prod + PPE); everything else is refused at accept.
  access_rules = [
    "allow 20.33.104.56/30", "allow 20.157.95.120/30", "allow 104.40.53.158",
    "allow 20.33.26.8/30",   "allow 20.47.116.92/30",  "allow 104.42.103.64",
    "deny all"
  ]
  ssl_options {
    certfile   = "${EMQX_ETC_DIR}/certs/server-fullchain.pem"
    keyfile    = "${EMQX_ETC_DIR}/certs/server.key"
    cacertfile = "${EMQX_ETC_DIR}/certs/ms-client-ca.pem"
    verify = verify_peer
    fail_if_no_peer_cert = true
    versions = ["tlsv1.3", "tlsv1.2"]
    # Optional, when a single listener must present different certificates by SNI:
    # see the SNI section below.
  }
  # The client certificate's subject DN becomes the username (exact subject check).
  # Use "cn" to match on the common name only.
  peer_cert_as_username = dn
  enable_authn = quick_deny_anonymous
}

# Internal listener for NF (bind to the private interface).
listeners.ssl.nf {
  bind = "10.0.0.10:8884"
  ssl_options {
    certfile = "${EMQX_ETC_DIR}/certs/server-fullchain.pem"
    keyfile  = "${EMQX_ETC_DIR}/certs/server.key"
    versions = ["tlsv1.3", "tlsv1.2"]
  }
}

# Password authentication for nf-publisher (built-in database). Add the user in the
# dashboard, or: POST /api/v5/authentication/password_based:built_in_database/users
authentication = [
  { mechanism = password_based, backend = built_in_database, user_id_type = username }
]

authorization {
  no_match = deny
  deny_action = disconnect
  cache { enable = true }
  sources = [ { type = file, enable = true, path = "${EMQX_ETC_DIR}/acl.conf" } ]
}

mqtt {
  max_qos_allowed = 1
  # Keep QoS 1 messages for Microsoft's persistent session while it reconnects.
  max_mqueue_len = 100000
  session_expiry_interval = 2h
}
```

`etc/acl.conf`:

```erlang
%% Microsoft SDLT client (subject DN from its certificate): subscribe only.
{allow, {user, "CN=<LPName>.telemetry.atlas.cih.microsoft.net,O=Microsoft Corporation,L=Redmond,ST=Washington,C=US"}, subscribe, ["LP_SITE/#"]}.
{deny,  {user, "CN=<LPName>.telemetry.atlas.cih.microsoft.net,O=Microsoft Corporation,L=Redmond,ST=Washington,C=US"}, publish, ["#"]}.
%% NF publisher: publish only.
{allow, {user, "nf-publisher"}, publish, ["LP_SITE/#"]}.
{deny, all}.
```

Notes:
- `peer_cert_as_username` works without an authentication backend on that listener. With `enable_authn = quick_deny_anonymous`, a client that sends no username is denied. To check a password Microsoft sends **as well**, add a password authenticator that keys on the DN username.
- In EMQX, `access_rules` is the listener's IP allow-list. Keep the cloud firewall rule too (defense in depth).
- Clustering (2+ nodes behind a TCP load balancer that passes the client address through, e.g. PROXY protocol with `proxy_protocol = true`) covers the redundancy requirement. Sessions are replicated across the cluster.

## SNI

Section 5.3.1 asks the LP to add "SNI allow-list entries" `<LPName>.telemetry.atlas.cih.microsoft.net` (prod) and `<LPName>.telemetry.atlastest.cih.microsoft.net` (PPE), and says that Microsoft generates the client certificate **after** SNI confirmation. The two readings below need confirming with Microsoft (see open questions):

1. **These names are the subjects of Microsoft's client certificates** (most likely, since the client certificate is issued per name). Then they are what the ACL `user` lines above must match. Prod and PPE are different users and could be scoped to different site trees.
2. **Microsoft's client sends these names as the TLS SNI.** Then the broker must accept a ClientHello for that name. mosquitto has one certificate per listener and does not filter on SNI, so it simply answers with its certificate, but Microsoft's verification then requires that name in the server certificate's SAN. EMQX does the same unless `ssl_options.server_name_indication` or an SNI-routing proxy is configured. In front of either broker, HAProxy or nginx `stream { ssl_preread on; }` can allow-list SNI values and pass through only those (TLS passthrough, so mTLS still ends at the broker).

Either way, the server certificate must cover the public DNS name Microsoft connects to.

## Azure Event Grid (managed broker)

Section 7.3 allows an MQTT broker built on **Azure Event Grid namespaces** under the same rules as section 5. It avoids running a broker:

- MQTT 3.1.1 and 5 on 8883, TLS 1.2/1.3, QoS 0/1 (SDLT needs 1).
- **Client authentication:** X.509 by CA chain (upload Microsoft's client CA as a namespace CA certificate, then match the client's subject through the client's `authenticationName`) or by thumbprint (avoid it, because the certificate rotates).
- **Authorization:** a topic space `{SITE}/#`. A permission binding gives the Microsoft client group the *Subscriber* role, and the NF client group the *Publisher* role.
- **IP filtering:** namespace public network access with IP firewall rules for the ranges above.
- **Custom domain names**, if Microsoft must connect with a specific host name or SNI.
- NF connects to the same namespace with the `azure-event-grid` connection preset (X.509 client authentication) and the `ms-sdlt` protocol.

## NF side

- **Connection profile:** the broker's internal listener, `protocolVersion: "3.1.1"`, `publish.qos: 1`, a stable `clientId`. The `ms-sdlt` protocol rejects other MQTT versions and QoS 0 (`connection.protocolVersions`, `minQos`).
- **Integration:** `protocol: ms-sdlt`, role `edge`, `readOnly: true` (the protocol has no inbound routes, and the flag makes this explicit), `params.site_name` = the site's topic root, `params.shape` = the payload shape agreed with Microsoft, and a `tag_prefix` if tags must be unique across sites. Point templates set `telemetryType`, `kind: alarm|binary|status` and `polarity` for discrete points, and `tag` for an explicit tag name.
- **Name stability:** `export.pin: true` freezes each point's tag name the first time it is published. Renames in NF do not change what Microsoft sees. Collisions are withheld and reported.
- **Heartbeat:** every tag is republished at least every 55 s with its last value, the original EventTime and `IsIntegrity: 1`.
- **Buffering:** add the `store_and_forward` behavior (`mode: values`) to replay through broker outages with the original EventTime.
- **Verification:** `node test/sim/sdlt-consumer.js --url mqtts://broker:8883 --site LP_SITE --ca server-ca.pem --cert test-client.pem --key test-client.key` subscribes like Microsoft and reports rule violations (non-numeric values, forbidden characters, duplicate tags, gaps over 60 s, EventTime format).

## Redundancy

The 99.9 % uptime (section 4.1.4) belongs to the LP's whole chain:

- **Broker:** an EMQX cluster, or mosquitto active-standby behind a floating IP or DNS failover, with persistent sessions on shared storage.
- **NF:** an NF pair, or a single NF with `store_and_forward` so that short outages lose no data.
- **Microsoft's catch-up after its own disconnects:** this depends on Microsoft using a persistent session (`clean session = false` and a fixed client id). QoS 1 messages are then queued at the broker (`max_queued_messages` / `max_mqueue_len`).

## Open questions for Microsoft

1. **SNI:** are `<LPName>.telemetry.atlas[test].cih.microsoft.net` the **subjects of Microsoft's client certificates**, or the **SNI host names** Microsoft's client sends? What exact subject string should the broker match, and does it change at each renewal?
2. **Password plus mTLS:** does Microsoft send a username and password together with its client certificate (section 5.3.1 asks for "credentials (username/password)")? Must the broker check both?
3. **Session:** does Microsoft connect with a persistent session and a fixed client id, so the broker should queue QoS 1 messages while Microsoft is disconnected? For how long?
4. **TLS version:** is TLS 1.2 acceptable for production, or is 1.3 mandatory (sections 4.1.2 and 5.2.3 differ)?
5. **Topics under `{SITE}/`:** any expected structure, or is `{SITE}/telemetry` (shapes a and b) or `{SITE}/{device}` (shapes c and d) fine?
6. **Heartbeat:** is the 60 s rule per tag (implemented) or per device message? Does a COV publish count as the heartbeat for that tag (implemented: yes, `IsIntegrity: 0`)?
7. **EventTime digits:** 3 or 4 fractional digits (the text shows `ss.ssss`, the examples `ss.sss`)? Parameter `time_digits`, default 3.
8. **Quality when NF has no value yet:** omit the tag (implemented) or send the last known value with `Quality: 0`?
9. **Prod and PPE:** one broker with two client identities, or separate brokers? Separate site trees?
10. **Retained messages:** should the latest value per topic be retained, so a fresh subscription gets data at once? Off today.

These choices are encoded as parameters of `ms-sdlt.yaml`: `shape`, `site_name`, `topic_suffix`, `tag_prefix`, `include_device`, `tag_separator`, `forbidden_chars`, `default_telemetry_type`, `time_digits`, `include_quality`, `include_integrity`, `datacenter`.
