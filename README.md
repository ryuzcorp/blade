<p align="center"><img src="docs/logo.svg" alt="A winged sword with a drop of blood below its tip" height="280"></p>
<h1 align="center">BLADE</h1>
<p align="center"><b>B</b>lood <b>L</b>ang <b>A</b>ctor <b>D</b>urable <b>E</b>xecution</p>

A runtime for Durable Objects, written in [Blood](https://blood-lang.org). Programs run in
[PsychoScript](https://github.com/anomalyco/psychoscript), a JavaScript interpreter. There is no V8, JavaScriptCore or
Bun.

**Proof of concept.** Blood calls itself early pre-alpha and PsychoScript's Blood port is young. Programs are jailed and
limited, but nobody has audited any of it: run only code you trust, and don't put it on the internet.

## Install

Linux on x86-64 or arm64, with `bwrap` (package `bubblewrap`) and `prlimit` (`util-linux`). With
[mise](https://mise.jdx.dev):

```sh
mise use -g github:ryuzcorp/blade
```

Or into `/usr/local/bin` or `~/.local/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/ryuzcorp/blade/main/scripts/install.sh | sh
```

Both check the download against the release's `SHA256SUMS`. `gh attestation verify FILE --repo ryuzcorp/blade` shows
that a file was built here. For a prerelease, use `'github:ryuzcorp/blade[prerelease=true]'` or `sh -s -- --beta`.

If `bwrap` has "no permissions", the system forbids user namespaces, as Ubuntu 24.04 and containers do. On Ubuntu:
`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`. That permits them for every program.

## Run

```sh
blade serve examples/counter             # http://127.0.0.1:8787
curl localhost:8787/increment
```

| Option | Default | |
|---|---|---|
| `--port N` | 8787 | |
| `--host ADDR` | 127.0.0.1 | The IPv4 address to serve on |
| `--data DIR` | `APP/.blade` | |
| `--cells N` | 4 | Processes that run the app, 1 to 16. May change between runs |
| `--allow-fetch HOST` | none | A host that programs may `fetch`, or `*.example.com`, or `*` for all public ones. Repeatable |
| `--bucket s3://NAME[/PREFIX]` | none | Keep all data in this bucket, and share it with every other node that uses it |
| `--endpoint URL` | | Of the S3 server. Needed with `--bucket` |
| `--region NAME` | `AWS_REGION`, or `auto` | |
| `--advertise ADDR:PORT` | 127.0.0.1:8788 | Where the other nodes reach this one |

An app is a directory with JavaScript or TypeScript modules and a `wrangler.json`, which is plain JSON without comments:

```json
{
  "main": "worker.js",
  "vars": { "GREETING": "hello" },
  "durable_objects": { "bindings": [{ "name": "ROOMS", "class_name": "Room" }] },
  "kv_namespaces": [{ "binding": "KV", "id": "kv" }],
  "d1_databases": [{ "binding": "DB", "database_id": "db" }],
  "r2_buckets": [{ "binding": "FILES", "bucket_name": "files" }],
  "queues": { "producers": [{ "binding": "JOBS", "queue": "jobs" }], "consumers": [{ "queue": "jobs" }] },
  "triggers": { "crons": ["*/5 * * * *"] }
}
```

## More than one machine

Start BLADE on each machine with the same app and the same bucket, on an S3 server that supports conditional writes (tested with RustFS):

```sh
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
blade serve app --host 0.0.0.0 --bucket s3://my-app --endpoint https://ACCOUNT.r2.cloudflarestorage.com \
  --advertise 10.0.0.1:8788
```

Any node answers any request. It works as [Cello](https://github.com/ryuzcorp/cello) does with a bucket:

- **One owner:** every object runs on one node, and the others pass its requests on. Nodes find each other through the
  bucket; there is no other server.
- **Nothing is said before it is safe:** an object's changes go to the bucket as [LTX](https://github.com/superfly/ltx)
  files. An answer, a call or a WebSocket message that depends on a write leaves once the bucket has it. A write
  therefore takes as long as two requests to the bucket. One that only reads does not wait.
- **A node that dies** loses nothing it confirmed. The others take over its objects as they are needed, after about ten
  seconds; after a clean stop at once. Alarms that were due run then.
- **A node that cannot reach the bucket** for 5 to 8 seconds stops, so run it under something that starts it again.

Use a private network for `--advertise`. Nodes prove to each other that they know a secret from the bucket, but what
they send is not encrypted.

What Cello has and this has not: confirming a write once other nodes have it, which is faster than a bucket; moving
objects to spread the load; loading a large database page by page (here it is downloaded whole, on the first request
after a move); and deploying the app through the bucket.

## How it works

- **Front process:** serves HTTP and WebSockets, routes, and kills any other process that is silent for 3 seconds. Runs
  no program code.
- **Cell processes:** each in a `bwrap` jail with no network, no capabilities, 2 GB of address space, and no files but
  the app, its data and `/usr`. A cell holds one VM for the worker and one per object, and owns its share of the objects.
- **Egress process:** outbound `fetch`, only if a host is allowed. It can't see the app or its data.
- **Fleet process:** only with a bucket. It has the credentials, and sees neither the app nor any program.
- **Storage:** one SQLite file per object. What an event writes until its next `await` is one transaction, committed
  before any answer or call leaves. An event stopped by a limit leaves nothing it had not committed.
- **Events interleave** at every `await`, as on Cloudflare. `blockConcurrencyWhile` holds the others back.
- **Hibernation:** after 10 idle seconds an object's whole VM, memory included, is saved in its SQLite file and dropped.
  The next event resumes it without running the constructor. A crash can lose memory, but never pair old memory with
  newer storage. New code ignores old snapshots.
- **KV, D1, R2, queues and cron** are Durable Objects of a second program that the app can't touch.

[docs/architecture.md](docs/architecture.md) has the rest, down to the protocol between the processes.

A VM gets 1 second without an `await`, and 64 MB of memory. On a laptop: 0.2 ms for a call to an object that writes a
row, 6 ms to create an object, 9 ms to wake one, 60 MB/s into R2. A cell takes 22 MB, and 2 MB more per object in memory.

## Works

- **Workers:** `fetch`, `queue` and `scheduled` handlers; `waitUntil`, also after the answer; streamed bodies both ways;
  WebSockets; timers; `fetch` with an allowlist; `crypto.subtle` (digests, HMAC, AES-GCM, HKDF, PBKDF2, ECDSA, Ed25519,
  verifying RSA signatures); `FormData` and `Blob`; `structuredClone`.
- **Durable Objects:** RPC with everything a structured clone can carry; `sql.exec`, `kv` and async storage,
  `transactionSync`; alarms; hibernating WebSockets with tags, attachments and automatic answers.
- **KV:** metadata, expiry, listing by prefix. **R2:** ranges, conditions, multipart uploads. **D1:** `batch`, `exec`,
  sessions.
- **Queues:** batches, delays, retries, dead letter queues. At least once.
- **Cron triggers:** a run that was due while BLADE was down happens once, at the next start.

## Doesn't

- `#private` fields, `Proxy`, `Symbol()`, `WeakRef`, `Intl`, WebAssembly, `node:` modules, and so most npm packages.
- Outbound `fetch`: IPv6, compressed answers, request bodies over 8 MiB, a `User-Agent` of your own.
- Inbound: TLS and HTTP/2. Put a proxy in front.
- RPC with functions, stubs or streams as arguments.
- `crypto.subtle`: AES-CBC, 192-bit keys, ECDH, signing with RSA.
- R2's checksums; an `etag` is random, not the MD5 of the object.

## Build

With Blood 0.0.19, clang and git, and `musl-dev` for a binary that runs on any Linux:

```sh
./scripts/build.sh [--static]            # makes bin/blade
./tests/e2e.sh                           # about three minutes; also needs curl, jq and python3
```

To release, set `VERSION` in `pkg/blade/main.blood`, land it on `main` and push the tag `vVERSION`. CI builds, tests and
publishes.

## License

[Apache-2.0](LICENSE). The build fetches PsychoScript (MIT) and Blood packages under their own licenses, and changes
PsychoScript with [these patches](patches).
