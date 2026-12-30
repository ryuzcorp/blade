---
title: Configuration
description: What wrangler.json may say, environments, constants and limits.
group: Use
order: 4
---

## Observability

With `blade serve --otel-endpoint http://collector:4318`, enable OTLP traces and logs per Worker:

```json
{"observability":{"enabled":true,"head_sampling_rate":1,"logs":{"enabled":true,"invocation_logs":true},"traces":{"enabled":true}}}
```

Each signal inherits `enabled` and `head_sampling_rate` from `observability` and may override them.
Rates must be numbers from 0 to 1; zero suppresses that signal. Sampling is deterministic from the
trace ID. Traces respect an incoming unsampled parent. Logs sample independently and correlate with
the invocation's trace and span IDs. `invocation_logs: false` suppresses the completion log, retaining
console and diagnostics channel records. Without configuration both signals are disabled. Existing
deployment-only fields such as `destinations` and `persist` remain accepted without local effect.

## App configuration

An app is a directory with JavaScript or TypeScript modules, or a [Blood package](blood.md), and a `wrangler.json` or
`wrangler.jsonc`. A binding without an id goes by its name. Keys that only concern deploying to Cloudflare have no effect, and
any other that BLADE doesn't know stops the start with its name:

```json
{
  "main": "worker.js",
  "assets": { "directory": "./public", "binding": "ASSETS", "run_worker_first": ["/api/*"] },
  "vars": { "GREETING": "hello" },
  "hyperdrive": [{ "binding": "DB_POOL", "id": "hd-1" }],
  "mtls_certificates": [{ "binding": "MY_CERT", "certificate_id": "cert-1" }],
  "send_email": [{ "name": "EMAIL", "allowed_destination_addresses": ["in@example.org"] }],
  "ratelimits": [{ "name": "RL", "namespace_id": "1001", "simple": { "limit": 10, "period": 60 } }],
  "version_metadata": { "binding": "CF_VERSION_METADATA" },
  "analytics_engine_datasets": [{ "binding": "METRICS", "dataset": "events" }],
  "durable_objects": { "bindings": [{ "name": "ROOMS", "class_name": "Room" }] },
  "kv_namespaces": [{ "binding": "KV", "id": "kv" }],
  "d1_databases": [{ "binding": "DB", "database_id": "db" }],
  "r2_buckets": [{ "binding": "FILES", "bucket_name": "files" }],
  "workflows": [{ "name": "orders", "binding": "ORDERS", "class_name": "Order" }],
  "queues": { "producers": [{ "binding": "JOBS", "queue": "jobs" }], "consumers": [{ "queue": "jobs" }] },
  "triggers": { "crons": ["*/5 * * * *"] }
}
```

Here `/api/*` goes to the Worker. Elsewhere a file in `public` answers first, and the Worker gets what has no file.
It can ask for one itself with `env.ASSETS.fetch(request)`. For just the files, this is the whole `wrangler.json`:

```json
{ "assets": { "directory": "./public" } }
```

## Durable Object migrations

Append a step to `migrations` when a class changes. Keep the old tags and what they did, in order.
Each tag must be non-empty and unique in the app. A class name can occur only once in a step.

```json
{
  "durable_objects": { "bindings": [{ "name": "ROOMS", "class_name": "Hall" }] },
  "migrations": [
    { "tag": "one", "new_sqlite_classes": ["Room", "Draft"] },
    { "tag": "two", "renamed_classes": [{ "from": "Room", "to": "Hall" }] },
    { "tag": "three", "deleted_classes": ["Draft"] }
  ]
}
```

`new_classes` and `new_sqlite_classes` both give a class SQLite storage. A rename keeps the ids,
SQL, KV and alarms. Its objects run their constructors again. A deletion removes all their data.
Remove the old binding too, or create the class again in a later step.

To take a class from another Worker in this app, put the step in the receiving Worker.

```json
{ "tag": "four", "transferred_classes": [{ "from": "Inbox", "from_script": "mail", "to": "Inbox" }] }
```

Give `mail` with `--service`. It must give up the class and its export. The receiving Worker must
export `Inbox`. A different `to` renames it too. BLADE reads service histories by Worker name,
then the main Worker's. Together they must keep the steps already applied as their prefix.

## Hyperdrive

Give `env.DB_POOL.connectionString` to a database driver, or use `env.DB_POOL.connect()` for a socket.
Read the address and password in the request that uses them. No `--allow-connect` is needed.
Each environment needs its own `hyperdrive` list. The operator supplies the URL for each
`id` with [`--hyperdrive` or `--secrets`](cli.md#hyperdrive).

For local development an entry may also have `"localConnectionString": "postgres://app@localhost/books"`.
Blade strips it before bundling or deploying. It accepts `caching` but does not cache query results.

## Routes

To give a `--service` Worker public requests, put `route` or `routes` in its own `wrangler.json`.

```json
{
  "name": "api",
  "routes": [
    "api.example.com/v1/*",
    { "pattern": "*.example.com/auth/*", "zone_name": "example.com" },
    { "pattern": "shop.example.org", "custom_domain": true },
    "/api/*"
  ]
}
```

For one pattern, `"route": "/api/*"` suffices. A path alone goes by any host. A custom domain takes
every path on that host. `zone_name` and `zone_id` have no effect here.

The host ignores case and the port. `*.example.com` leaves out `example.com` itself. An exact host
wins over a suffix, then the longer suffix wins. On the same host the longer path wins. Case matters
in the path. End a pattern with `*` to include longer paths and query strings. Start it with `http://`
or `https://` to match just that scheme.

Two Workers cannot declare the same route. For example, the custom domain `shop.example.org`
conflicts with `SHOP.example.org/*` on another Worker.

The app takes whatever matches nothing, even when it has routes of its own. The chosen Worker serves
its own files and handles WebSocket upgrades. A service binding still goes straight to the Worker it names.

BLADE handles the [queue pull and ack endpoints](cli.md#pulling-messages) before matching Worker
routes. Without a queue token those endpoints return 404.

## Client certificates and mail

Use `env.MY_CERT.fetch(url, init)` for HTTPS. The operator supplies `cert-1` with
[`--mtls-cert`](cli.md) and allows the host with `--allow-fetch`. A certificate binding alone gives no network access.

Import `EmailMessage` from `cloudflare:email`. The envelope addresses are separate from the MIME headers.
Give the constructor a string or a byte stream with From and To headers and a blank line before the body.

```js
import { EmailMessage } from "cloudflare:email";

export default {
  async fetch(request, env) {
    const raw = "From: out@example.org\r\nTo: in@example.org\r\nSubject: Hello\r\n\r\nHello";
    await env.EMAIL.send(new EmailMessage("out@example.org", "in@example.org", raw));
    return new Response("sent");
  },
  async email(message, env, ctx) {
    if (!message.headers.has("subject")) message.setReject("Missing subject");
  }
};
```

Every configured restriction must match the envelope. Use `destination_address` for one recipient,
`allowed_destination_addresses` for a list and `allowed_sender_addresses` for permitted senders.
Set `service` to the name of a `--service` Worker for delivery there. Otherwise delivery uses the
operator's webhook if present, or the same Worker's `email` handler. A `WorkerEntrypoint` receives
only the message. It exposes `from`, `to`, `headers`, `raw`, `rawSize`, `setReject(reason)`,
`forward(address, headers?)` and `reply(message)`. A reply reverses the envelope and returns to
the sender's Worker. Forwarding invokes the receiving Worker with the new envelope recipient and
optional extra `X-` headers. A rejection makes `send` reject.

## Rate limits, versions and analytics

`await env.RL.limit({ key: "account-7" })` returns `{ success }`. A positive integer `limit` applies
over the preceding 10 or 60 seconds. Bindings with the same `namespace_id` share admissions,
including legacy entries in `unsafe.bindings` with `"type": "ratelimit"` and the same fields.

`env.CF_VERSION_METADATA` holds the build digest as `id`, the configured Worker name as `tag`
(empty for an unnamed Worker), and the deployed config file's modification time as an ISO `timestamp`.

`env.METRICS.writeDataPoint({ indexes: ["ok"], doubles: [42], blobs: ["east"] })` returns immediately.
Use at most one string index (96 UTF-8 bytes), 20 finite doubles and 20 blobs totalling at most 16 KiB.
A blob can be a string, an ArrayBuffer or a view. Invalid input throws synchronously.
The dataset defaults to the binding name and retains the latest 10,000 points.

## Queues

A queue has one consumer across the app and its services. For example, a Worker consumes
`jobs` and an [HTTP client](cli.md#pulling-messages) reads what failed.

```json
{
  "queues": {
    "producers": [{ "binding": "JOBS", "queue": "jobs" }],
    "consumers": [
      { "queue": "jobs", "type": "worker", "max_batch_size": 10, "max_concurrency": 4,
        "max_retries": 3, "dead_letter_queue": "failed" },
      { "queue": "failed", "type": "http_pull", "visibility_timeout_ms": 30000 }
    ]
  }
}
```

`worker` is the default. A batch goes when it has `max_batch_size` messages (1 to 100, default 10)
or the first has waited `max_batch_timeout` seconds (0 to 60, default 5). Up to `max_concurrency`
batches run at once (1 to 32, default 1). `retry_delay` defaults to zero seconds.

With `http_pull`, the client chooses the batch size. A lease lasts `visibility_timeout_ms`
milliseconds (1 to 43,200,000, default 30,000). Either consumer retries a message `max_retries`
times (0 to 100, default 3), then sends it to `dead_letter_queue` if given, else drops it.

## Token and federated credential bindings

`oidc_tokens` and `federated_credentials` declare what a Worker may mint, not the credentials
themselves: the entries hold descriptors, so they are safe to keep in `wrangler.json`. A binding
name follows the same rule as every other binding. The audience is 1 to 2048 printable ASCII bytes
without whitespace; `alg` is `"ES256"` (the default) or `"RS256"`.

```json
{
  "oidc_tokens": [{ "binding": "TOKEN", "audience": "api.example.com" }],
  "federated_credentials": [
    { "binding": "AWS", "provider": "aws", "role_arn": "arn:aws:iam::123456789012:role/app", "region": "eu-west-1" },
    { "binding": "GCP", "provider": "gcp", "workload_identity_provider": "projects/123/locations/global/workloadIdentityPools/pool/providers/provider" }
  ]
}
```

Each provider has its own required fields. AWS takes a full IAM role ARN
(`arn:aws:iam::<12-digit-account-id>:role/<role-name>`) and a region such as `eu-west-1`
(China and GovCloud regions are not served); its audience defaults to `sts.amazonaws.com`.
Google takes a workload identity provider of the form
`projects/<numeric-project>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`,
an optional service-account email ending in `.gserviceaccount.com`, up to 20 scopes starting with
`https://www.googleapis.com/auth/` (defaulting to the `cloud-platform` scope), an optional subject
(a Google Workspace user email, requiring the service account and explicit scopes), and an
optional `target_url` (an HTTPS public DNS origin without a path, requiring the service account
and forbidding scopes and subject). Its audience defaults to
`https://iam.googleapis.com/<workload-identity-provider>`. Anthropic takes a lowercase-UUID
`organization_id`, a `federation_rule_id` starting with `fdrl_`, and optional `workspace_id`
(`wrkspc_`) and `service_account_id` (`svac_`); its audience defaults to
`https://api.anthropic.com`. OpenAI takes `identity_provider_id` and `service_account_id` of 1 to
256 printable ASCII bytes without whitespace; its audience defaults to
`https://api.openai.com/v1`.

`env.TOKEN.getToken()` mints the node's ES256 token for the binding's audience: the JWT carries
the JWT's claims (`iss`, `sub`, `aud`, `iat`, `nbf`, `exp` five minutes out, `jti`, `execution`,
`worker_id`, `version_id`), and the node's discovery documents and JWKS are public below
`/_blade/oidc/accounts/<account-id>` of every origin the node serves: the account and federated
discovery documents (the federated one names `{issuer}/federated`), and the JWKS at
`.well-known/jwks.json` (or the extension-less `.well-known/jwks`). Only `GET` and `HEAD` answer;
anything else on those paths is a 405. The account id lives in `<data>/oidc/account_id`
(generated on first boot) and the signing key in `<data>/oidc/keys/es256.json`; the issuer is
`BLADE_OIDC_ISSUER` when set, else `BLADE_PUBLIC_URL` joined with the issuer path, else the
listener the keeper opened. The JWKS answers `cache-control: no-cache` while the set is
incomplete; discovery answers `public, max-age=300`. An app naming a manifest feature this
binary does not serve is refused at load, before any program starts.

`alg: "RS256"` is accepted in configuration but not served: RSA key generation and signing do
not exist in Blood, so `getToken()` on such a binding rejects with `RS256 is not served yet`,
and the JWKS holds the ES256 key alone.

`env.AWS.fetch(...)` on a `federated_credentials` binding exchanges the node's freshly minted
JWT for the provider's credential and fetches with it, all host-side: the cell resolves the
binding from the Worker's own config (never the guest's) and mints an ES256 JWT for the
binding's audience with the federated issuer; the egress process exchanges it — AWS STS
`AssumeRoleWithWebIdentity`, Google STS plus IAM Credentials and OAuth2 for impersonation,
Anthropic and OpenAI token endpoints — caches the credential, and signs the request (SigV4
for AWS, bearer headers otherwise). The guest only sees the provider's answer. Each provider
checks the URL against its own allowlist (AWS service hosts but never STS, `*.googleapis.com`
or the configured `target_url`, exactly `api.anthropic.com` and `api.openai.com` with their
credential paths blocked), strips credential headers and query pairs, and never sends a
redirect, a body over a megabyte, or an exchange past five seconds. One refusal code names
what happened (`aws_host_not_allowed`, `anthropic_path_not_allowed`, `aws_unavailable`,
`token exchange request failed`, ...); provider bodies never reach the message, since they
may echo the JWT. Credentials live at most a day, refresh a third of their lifetime early (at
most five minutes), and a 401 drops one that has been in use for sixty seconds.
`BLADE_FEDERATED_TEST_BASE` points every provider endpoint at a loopback stub for tests; it
only ever names a loopback origin.

`blade deploy --json` prints the deployment's workload identity beside its sha: `uses` lists
the manifest features the app's bindings need (`oidc-tokens-v1`, `federated-credentials-v1`),
and `identity` holds `{issuer, federated_issuer, subject}` — the issuer exactly when
`oidc_tokens` bindings are present, the federated issuer (`{issuer}/federated`) exactly when
`federated_credentials` bindings are present, and always `subject: "worker:<id>"` — or `null`
without OIDC bindings or an account. The account is `BLADE_OIDC_ACCOUNT_ID` when set, else
derived over the bucket URL; the issuer follows the same rules as for serving.

## Artifact bindings

`artifacts` gives a Worker a repository surface over one namespace: repository records,
refs and content-addressed blobs, without the git protocol. The entries hold no secrets, so they
are safe to keep in `wrangler.json`. A binding name follows the same rule as every other binding;
the namespace is 2 to 63 bytes starting with a letter or digit, holding only letters, digits,
`.`, `_` and `-`. Blade serves Artifacts locally, so `remote` stays absent or `false`.

```json
{
  "artifacts": [{ "binding": "REPOS", "namespace": "acme" }]
}
```

One namespace is one `$D1` object (`artifacts/<namespace>`), granted with the binding; every
operation runs its statements in a single transaction. `env.REPOS` exposes `create(name, opts)`,
`get(name)`, `list({ limit, cursor })`, `import(...)` and `delete(name)`, and each repository
exposes `info()`, `fork()`, `createToken()`, `listTokens()`, `revokeToken()`, `log()`,
`listRefs()`, `readCommit()`, `readTree()`, `readBlob()` and `readFile()`, with the documented names,
limits and error codes. Reads against an empty repository report absence (`readTree` returns
`null`, `listRefs` lists no refs, `log` returns `[]`). `create` answers the repository beside
its first token: a write token for thirty days, the only credential until the worker mints
more. `remote` is the repository's smart-HTTP path (`/git/<namespace>/<name>.git`).

### Host API

The operator data plane also serves the repository control surface under
`/_blade/artifacts/v1/namespaces/<namespace>/repos`, behind `BLADE_DATA_TOKEN`. Without a
token these paths fall through to the app; a missing or wrong bearer token gets 401, and
every failure answers `{code, message, numericCode}` with its status map.

```sh
curl -H "Authorization: Bearer $BLADE_DATA_TOKEN" \
  -X POST "http://127.0.0.1:8787/_blade/artifacts/v1/namespaces/acme/repos" \
  --json '{"name":"demo"}'
```

`GET` and `POST` on `repos` list (up to 200 per page, with `limit` and an opaque `cursor`)
and create repositories (`name`, optional `description`, `default_branch` defaulting to
`main`, and `readOnly`); creation answers beside the initial write token. `GET` and `DELETE`
on `repos/<name>` inspect and drop one. `POST` on `repos/<name>/fork` copies the row and the
ref pointers — never the bytes — into `{name, description?}`; `POST` on
`repos/<name>/import-bundle` takes the raw bytes of a v2 `git bundle` and only fills an
empty repository, while `{source:{url}}` stays invalid. `GET` and `POST` on
`repos/<name>/tokens` list and mint per-repo tokens (`scope` of `read` or `write`, `ttl`
between 60 and 3153600 seconds defaulting to a day); `DELETE` on
`repos/<name>/tokens/<id>` revokes one. Content reads ride `repos/<name>/refs` (optional
`prefix=refs/…`, up to 100), `/log` (`ref`, up to 1000 commits), `/commits/<sha>`,
`/tree` (`ref`, `path`), `/blobs/<sha>` and `/file` (`ref`, `path`); blobs and files past
32 MiB answer 413.

### Git smart HTTP

Plain git speaks to the same store at `/git/<namespace>/<name>[.git]/{info/refs,upload-pack,receive-pack}`,
over protocol v0 and v2. The credential is the operator token (Bearer, or Basic with any
username) or a per-repo token; git's password field carries it whole, including the
`?expires=` suffix. Unknown repositories, missing tokens, expired tokens, revoked tokens,
wrong-repository tokens and read-scope tokens on push all answer the same uniform
`401` with a `Basic realm="git"` challenge, so existence never leaks. Cloning an empty
repository advertises no refs, and the default branch checks out by name.

Pushes are fast-forward-only by default: a forced update or a deletion is refused per ref
(`ng`), while everything else still lands. Send `X-Artifacts-Push-Policy: any` to allow
force-pushes and deletions; any other policy value fails the receive with 400. A push past
[`BLADE_ARTIFACTS_MAX_PUSH_BYTES`](cli.md#artifact-hosting) fails with 413.

Each push appends one event per ref to the namespace log and, when a webhook pair is
configured, POSTs signed batches of up to 64 to it: `{delivery, from_seq, cursor, events}`
with `x-artifacts-signature` holding the HMAC-SHA256 of the exact `{from_seq, cursor,
events}` bytes and `x-artifacts-delivery` its sha256. The cursor advances on a 2xx only;
anything else is redelivered on the next push or the 60-second alarm sweep. Repository
creation and deletion events ride along best-effort.

## Environments, constants and limits

Both `blade serve app --env prod` and `blade deploy app --env prod --bucket … --endpoint …` select `env.prod`.
The app must have that environment. Each `--service` uses its own `env.prod` if present, or its top-level config.
An environment inherits the routes unless it sets `route` or `routes`. Use `"routes": []` to clear them.

```json
{
  "main": "worker.ts",
  "env": {
    "prod": {
      "vars": { "GREETING": "hello" },
      "define": { "DEBUG": "false", "process.env.MODE": "\"production\"" },
      "limits": { "cpu_ms": 50, "subrequests": 5 }
    }
  }
}
```

As in Wrangler, an environment that says nothing else inherits `main`, the compatibility date and flags, `no_bundle`,
`rules`, assets, triggers and `limits`. It inherits no `vars`, `define`, bindings, queues or tail consumers: give it its own.
Deploy only sends the selected configuration. Its vars and constants are visible to anyone who can read the bucket.
Keep secrets out of them. Use [`--secrets`](cli.md) for secret bindings.

### Local secrets

For `blade serve app` without a bucket, put development values in `app/.dev.vars`.
Keep these files out of version control. The format is dotenv, for example

```dotenv
API_TOKEN="test#token"
export LABEL='local test'
MESSAGE="first line\nsecond line"
```

Unquoted values stop at a comment. Quoted values can span lines. Double quotes expand
`\n` and `\r`. The last definition wins. With `--env prod`, BLADE reads only
`.dev.vars.prod` if present and otherwise falls back to `.dev.vars`.
Development values override `--secrets`, which overrides `vars`. The main
Worker and its Durable Objects receive strings on `env`. Services do not inherit them.
Files beginning with `.dev.vars` are excluded from static assets, bundles and deployments.
A bucket-backed server ignores local dotenv files. Objects hibernate with what the program
had in memory, so the data directory and the bucket need the protection of the secrets themselves.

Each `define` value is a string containing JSON or an identifier such as `globalThis.VERSION`. Both esbuild and
the built-in module loader substitute identifiers and dotted references in code. The example makes `DEBUG` a boolean
and `process.env.MODE` a string.

A Worker and its objects get 1000 ms per turn and 10000 subrequests per invocation by default. The config takes the
values that Cloudflare takes. Each is capped by the corresponding
`serve` option on each node. A larger ceiling alone leaves the default unchanged. Fetches and binding calls
share the invocation's counter across awaits.
