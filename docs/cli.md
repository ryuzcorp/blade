---
title: Command line
description: Every option of blade serve, HTTPS, and which hosts an app may reach.
group: Use
order: 3
---

```sh
blade serve [APP] [options]
blade deploy [APP] [options]
blade build APP [--env NAME] [--out DIR]
```

`blade build` makes an app that Wrangler can deploy from a [Worker in Blood](blood.md), in `APP/build` unless `--out` says where.

`blade deploy` puts an app into a bucket, for [more than one machine](fleet.md).

| Option | Default | |
|---|---|---|
| `--env NAME` | top level | Select a named configuration of a local app |
| `--secrets FILE` | none | Dotenv file of secret bindings for the main Worker and its objects, on every node |
| `--admin ADDR:PORT` | off | Separate plain HTTP listener for health checks and Prometheus |
| `--max-cpu-ms N` | 1000 | Ceiling for a Worker's processor time per turn, 10 to 30000 ms |
| `--max-subrequests N` | 10000 | Ceiling for calls per invocation, up to 10 million |
| `--port N` | 8787 | |
| `--host ADDR` | 127.0.0.1 | The IPv4 or IPv6 address to serve on, for example `::1` or `[::1]` |
| `--trust-proxy CIDR` | none | Trust client addresses and schemes from this proxy network. Repeatable |
| `--tls-cert FILE` | none | PEM certificate chain, server leaf first (CA certificates cannot be leaves). Requires `--tls-key` |
| `--tls-key FILE` | none | Matching unencrypted PEM private key. Requires `--tls-cert` |
| `--data DIR` | `APP/.blade` | Without a local app, `.blade` in the current directory |
| `--cells N` | 4 | Processes that run the app, 1 to 16. May change between runs |
| `--max-object-bytes N` | 10 GiB | What one object may keep. Then its writes fail with `SQLITE_FULL` |
| `--max-data-bytes N` | 50 GiB | What all objects may keep, each cell an equal part of it |
| `--allow-fetch HOST` | none | A host for `fetch` and client WebSockets, or `*.example.com`, or `*` for all public ones. Repeatable |
| `--allow-connect HOST:PORT` | none | Where programs may open sockets, or `*.example.com:PORT`, `HOST:*`, or `*:*` for all public ones. Repeatable |
| `--hyperdrive ID=URL` | none | PostgreSQL or MySQL origin for this Hyperdrive ID. Repeat with distinct IDs |
| `--mtls-cert ID=CERT.pem,KEY.pem` | none | Leaf-first client chain and matching unencrypted key for `mtls_certificates`. Repeat with distinct IDs |
| `--email-endpoint URL` | none | Webhook for `send_email` bindings without a target service |
| `--otel-endpoint URL` | none | OTLP/HTTP JSON collector; a bare origin appends `/v1/traces` and `/v1/logs`, otherwise preserves the exact path |
| `--otel-header NAME=VALUE` | none | Collector header, repeatable. Prefer newline-separated `BLADE_OTEL_HEADERS` to keep credentials out of argv |
| `--ai-endpoint URL` | none | Inference endpoint for Workers with an `ai` binding |
| `--service DIR` | none | Another Worker. Its [routes](configuration.md#routes) can take public requests. `services`, `script_name` and `tail_consumers` refer to the `name` in its config. Repeatable |
| `--bucket s3://NAME[/PREFIX]` | none | Keep all data in this bucket, and share it with every other node that uses it |
| `--endpoint URL` | | Of the S3 server. Needed with `--bucket` |
| `--region NAME` | `AWS_REGION`, or `auto` | |
| `--advertise ADDR:PORT` | 127.0.0.1:8788 | Where the other nodes reach this one, for example `[::1]:8788` |

## Hyperdrive

```sh
blade serve app --hyperdrive hd-1=postgres://app@localhost/books
```

For passwords use `BLADE_HYPERDRIVE_hd-1=postgresql://app:password@db.example.org/books?sslmode=require`
in the `--secrets` file on each node. A command line is visible to other users. Escape special characters
in the user, password and database name as in a URL. Restart to change the origin.

The flag wins over the file. Without a bucket, `.dev.vars` overrides the file. If none names the ID,
blade tries `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB_POOL` for the binding `DB_POOL`
in the environment or the file, then `localConnectionString` in the config. Neither fallback applies with a bucket.
These variables never become Worker bindings.

## Behind a proxy

```sh
blade serve app --service api --trust-proxy 127.0.0.1/32 --trust-proxy ::1/128
```

By default `CF-Connecting-IP` is the address of the TCP peer. The URL says `https` only with TLS.
BLADE discards `X-Forwarded-*` from untrusted peers. It discards
`True-Client-IP` from every peer.

For a peer in a trusted network, BLADE takes a single IP from `CF-Connecting-IP`. Without one it reads
`X-Forwarded-For` from the right, past trusted proxies, to the first untrusted address. A bad hop or
no such address leaves the peer's IP. `X-Forwarded-Proto` sets the scheme only with one `http` or
`https` value; multi-value chains fall back to the socket scheme.
Trust only proxies that replace the headers a client could supply. Give each network its own option,
for example `--trust-proxy 10.0.0.0/8 --trust-proxy fd00::/8`. Mapped IPv4 addresses use the IPv4 rules.

## Outbound client authentication and email

OpenTelemetry export also requires `observability` in each Worker's config. Collector headers go only
to egress. Export bypasses the Worker fetch allowlist; it does not grant Workers access to the collector.
Redirects are refused. Export is best effort, bounded, and never awaited by a Worker response or shutdown.

```sh
blade serve app --allow-fetch api.example.org --mtls-cert cert-1=/etc/blade/client.pem,/etc/blade/client.key
blade serve app --service inbox --email-endpoint https://mail.example.org/receive
```

Keep both client files outside app, service and data directories. Each must be a regular file of at most
64 KiB with no symbolic or additional hard links. Restart to replace client identities.
The webhook receives a JSON POST with `messageId`, `from`, `to` and base64 `raw`. It must return a 2xx
status. Redirects fail. This option grants no general fetch access.

Configure `ratelimits`, `version_metadata` and `analytics_engine_datasets` in
[`wrangler.json`](configuration.md). Analytics points use the existing `--data` directory and storage limits.

## IPv6

Use `--host ::1` for IPv6 loopback and open `http://[::1]:8787/`. The port is always a separate
option. With `--host ::` the listener binds all IPv6 interfaces and accepts IPv4 too when the kernel
allows IPv4-mapped connections (`net.ipv6.bindv6only=0`). For `--advertise`, put brackets
around an IPv6 address before adding the port. Choose an address the other nodes can reach.

## Secrets

Put production values in a dotenv file outside the data directory, app and service
projects, hand it out like any other credential, and name it on every node:

```sh
printf 'TOKEN=opaque-value\n' > /etc/blade/secrets.env
blade serve app --data /var/lib/blade --secrets /etc/blade/secrets.env
```

The file must be a regular file with no other hard links, and is read once at startup.
The main Worker and its Durable Objects receive the values as strings on `env`, overriding
`vars`. Services do not inherit them. The values override `vars` and, locally, `.dev.vars`
overrides the file. Together they may take up to 64 KiB. A changed file only takes effect
after a restart, and objects wake without their snapshots then, with the new values.

## Pulling messages

Set `BLADE_QUEUE_TOKEN` in the environment of `blade serve` or in `--secrets` on each node.
The file wins. Front keeps this token out of Worker bindings. It grants access to all
[`http_pull` queues](configuration.md#queues) on the public port. Use HTTPS off loopback.
Without a token these paths return 404. A missing or wrong bearer token gets 401.

```sh
curl -H "Authorization: Bearer $BLADE_QUEUE_TOKEN" --json '{"batch_size":5}' \
  http://127.0.0.1:8787/queues/failed/messages/pull
curl -H "Authorization: Bearer $BLADE_QUEUE_TOKEN" \
  --json '{"acks":[{"lease_id":"…"}],"retries":[{"lease_id":"…","delay_seconds":10}]}' \
  http://127.0.0.1:8787/queues/failed/messages/ack
```

Both take POST. Pull accepts `{}`, `batch_size` (1 to 100, default 5) and an optional
`visibility_timeout_ms` for this batch. It returns `message_backlog_count` and `messages`
right away, even if empty. Each has `id`, `timestamp_ms`, `attempts`, `lease_id`, `body`
and `metadata["CF-Content-Type"]`. JSON and text come as values, bytes and BLADE's
structured clone as base64.

Send each `lease_id` once in `acks` or `retries`. A retry waits `delay_seconds` (default 0).
A lease left out expires and the message counts as a failed delivery. Late answers have no effect.

## Operator data plane

Set `BLADE_DATA_TOKEN` in the environment of `blade serve` or in `--secrets` on each node.
The file wins. Front keeps this token out of Worker bindings. It grants reads and writes to
D1, KV and R2 and the cell listing on the public listener, under `/_blade/admin/v1/`. Use HTTPS
off loopback. Without a token these paths fall through to the app; a missing or wrong bearer
token gets 401.

All calls take POST with a JSON body, except the R2 put, whose body is the object itself:

```sh
curl -H "Authorization: Bearer $BLADE_DATA_TOKEN" \
  --json '{"sql":"SELECT * FROM t","params":[]}' \
  http://127.0.0.1:8787/_blade/admin/v1/d1/main/query
curl -H "Authorization: Bearer $BLADE_DATA_TOKEN" \
  --json '{"key":"k","value":"v"}' \
  http://127.0.0.1:8787/_blade/admin/v1/kv/session/put
printf 'bytes' | curl -H "Authorization: Bearer $BLADE_DATA_TOKEN" --data-binary @- \
  'http://127.0.0.1:8787/_blade/admin/v1/r2/files/put?key=a'
curl -H "Authorization: Bearer $BLADE_DATA_TOKEN" \
  --json '{}' 'http://127.0.0.1:8787/_blade/admin/v1/cells?limit=100'
```

The store rides the path: `d1/<database>/<query|execute|batch|schema|export|size>` and
`d1/<database>/migrations/<pending|apply>`, `kv/<namespace>/<get|put|delete|list|info|bulk-put|bulk-delete>`,
`r2/<bucket>/<get|head|put|delete|list>`. D1 and KV run on the owning object, so a call sees
what the binding sees; R2 streams bodies both ways without holding them whole. The R2 put
takes its key and optional `httpMetadata`/`customMetadata` JSON from the query string and
fails past 5 GiB. The export answers the database as SQL text without the `_blade_` tables;
migrations apply in order against a ledger table (default `d1_migrations`, a plain identifier).
The listing walks the fleet bucket's claimed objects and needs one: without a bucket it
answers 503.

## Artifact hosting

Three variables tune the [Artifact host API and git access](configuration.md#artifact-bindings).
Set them in the environment of `blade serve` or in `--secrets` on each node; the file wins.
Half a webhook pair refuses the boot, and a bad push cap refuses it too.

```sh
printf 'BLADE_ARTIFACTS_MAX_PUSH_BYTES=67108864\nBLADE_ARTIFACTS_WEBHOOK_URL=https://hooks.example.org/artifacts\nBLADE_ARTIFACTS_WEBHOOK_SECRET=opaque-value\n' >> /etc/blade/secrets.env
blade serve app --data /var/lib/blade --secrets /etc/blade/secrets.env --allow-fetch hooks.example.org
```

- `BLADE_ARTIFACTS_MAX_PUSH_BYTES` caps one push: a declared POST body past it gets 413
  before buffering, while a chunked body is cut off at the object. Missing or blank selects
  the default of 32 MiB; anything else must parse as bytes within 1 MiB to 1 GiB.
- `BLADE_ARTIFACTS_WEBHOOK_URL` with `BLADE_ARTIFACTS_WEBHOOK_SECRET` delivers one signed
  POST per push (plus best-effort repository creation and deletion events) to the URL.
  Name the hook host with `--allow-fetch`, or the delivery fails like any other egress.
  Without the pair pushes still land; only the deliveries stay silent.

## Health and metrics

With `--admin 127.0.0.1:9090`, scrape `http://127.0.0.1:9090/metrics` with Prometheus.
Keep this listener on a trusted network. It has no authentication or TLS, even when the public
listener uses HTTPS. Only GET is supported. These three paths on the public port still go to the app.

- `/healthz` returns 200 and `ok` while front answers, through a cell restart and the shutdown drain.
- `/readyz` returns 200 and `ready` after the app and all processes are ready. It returns 503
  during startup, replacement, rolling deployment and the shutdown drain. A fleet node needs its lease and an active app.
- `/metrics` returns Prometheus text format 0.0.4. These are the node's own operator metrics,
  separate from the analytics engine a Worker writes to. Request counts by kind and status and a
  duration histogram cover routed requests through response headers. Cell, object and WebSocket
  gauges show current load. Counters track restarts, hibernations, turn outcomes and CPU seconds. Fleet nodes
  also expose successful LTX uploads and the number of pending commits.

## HTTPS

Without the TLS options, the listener serves plain HTTP/1.1. To serve HTTPS on the same port instead, run

```sh
blade serve examples/counter --tls-cert /etc/blade/fullchain.pem --tls-key /etc/blade/key.pem
```

Keep the key outside the app and service projects (including their esbuild workspaces) and the data directory.
Use a file with no other hard links. Each PEM file may be up to 64 KiB.
After replacing both files, send `SIGHUP` to `blade serve`. New connections use the new certificate.
An invalid pair leaves the old one in use. Existing connections stay open in either case.
Blood's native TLS implementation is unaudited and its authors advise against production use.


## Outbound connections

Ordinary fetches and sockets need `--allow-fetch` or `--allow-connect`. A Hyperdrive binding grants only its own database.

Outbound connections try both IPv4 and IPv6. Quote bracketed addresses in the shell, for example
`--allow-fetch '[::1]'` or `--allow-connect '[2001:db8::1]:443'`. To allow a single HTTP or WebSocket port on an
IPv6 host, use `--allow-fetch '[::1]:8080'`. Only an explicit address or `localhost` can allow a private destination.
Wildcards check each DNS answer and each redirect, including the IPv4 address inside an IPv4-mapped IPv6 address.
