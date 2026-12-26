<p align="center"><img src="docs/logo.svg" alt="A winged sword with a drop of blood below its tip" height="280"></p>
<h1 align="center">BLADE</h1>
<p align="center"><b>B</b>lood <b>L</b>ang <b>A</b>ctor <b>D</b>urable <b>E</b>xecution</p>

A runtime for Durable Objects, written in [Blood](https://blood-lang.org). Programs run in
[Bless](https://github.com/ryuzcorp/bless), a JavaScript interpreter in Blood too. There is no V8, JavaScriptCore or Bun.

**Proof of concept.** Blood calls itself early pre-alpha and Bless is young. Programs are jailed and
limited, but nobody has audited any of it: run only code you trust, and don't put it on the internet.

## Install

Linux on x86-64 or arm64, with `bwrap` (package `bubblewrap`) and `prlimit` (`util-linux`). With
[mise](https://mise.jdx.dev):

```sh
mise use -g 'github:ryuzcorp/blade[prerelease=true]'
```

Or into `/usr/local/bin` or `~/.local/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/ryuzcorp/blade/main/scripts/install.sh | sh -s -- --beta
```

Both check the download against the release's `SHA256SUMS`. `gh attestation verify FILE --repo ryuzcorp/blade` shows
that a file was built here. There are only betas so far; both commands ask for the newest. mise takes a release a day
after it came out, unless you name it: `'github:ryuzcorp/blade[prerelease=true]@0.1.0-beta.1'`.

If `bwrap` has "no permissions", the system forbids user namespaces, as Ubuntu 24.04 and containers do. On Ubuntu:
`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`. That permits them for every program.

## Run

```sh
blade serve examples/counter             # http://127.0.0.1:8787
curl localhost:8787/increment
```

With `--bucket` you can leave out the directory. Give the bucket its app first with
[`blade deploy`](#more-than-one-machine).

| Option | Default | |
|---|---|---|
| `--port N` | 8787 | |
| `--host ADDR` | 127.0.0.1 | The IPv4 address to serve on |
| `--data DIR` | `APP/.blade` | Without a local app, `.blade` in the current directory |
| `--cells N` | 4 | Processes that run the app, 1 to 16. May change between runs |
| `--max-object-bytes N` | 10 GiB | What one object may keep. Then its writes fail with `SQLITE_FULL` |
| `--max-data-bytes N` | 50 GiB | What all objects may keep, each cell an equal part of it |
| `--allow-fetch HOST` | none | A host that programs may `fetch`, or `*.example.com`, or `*` for all public ones. Repeatable |
| `--allow-connect HOST:PORT` | none | Where programs may open sockets, or `*.example.com:PORT`, `HOST:*`, or `*:*` for all public ones. Repeatable |
| `--service DIR` | none | Another Worker that the app binds in `services`, by the `name` in its config. Repeatable |
| `--bucket s3://NAME[/PREFIX]` | none | Keep all data in this bucket, and share it with every other node that uses it |
| `--endpoint URL` | | Of the S3 server. Needed with `--bucket` |
| `--region NAME` | `AWS_REGION`, or `auto` | |
| `--advertise ADDR:PORT` | 127.0.0.1:8788 | Where the other nodes reach this one |

An app is a directory with JavaScript or TypeScript modules and a `wrangler.json` or `wrangler.jsonc`. A binding without
an id goes by its name. Keys that only concern deploying to Cloudflare have no effect, and any other that BLADE doesn't
know stops the start with its name:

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

## Packages

If the app has [esbuild](https://esbuild.github.io), BLADE bundles it on every local start and on `blade deploy`, so packages work as
they do with Wrangler:

```sh
npm install hono
npm install -D esbuild
```

Hono, Zod, Drizzle ORM, itty-router, GraphQL, jsonwebtoken, Marked and xml2js run as they come and are part of the
tests. A package that needs `node:` modules wants `"compatibility_flags": ["nodejs_compat"]` or a recent date. `BLADE_ESBUILD` names an
esbuild that is somewhere else. It runs in a jail of its own: it can only read the project, which is the directory with
the lock file, and has no network.

esbuild is not required. Any bundler will do that makes one ES module, for example
[rolldown](https://rolldown.rs) with `transform: { target: "es2024" }` and `cloudflare:*` as external. Point `main` at
what it makes and set `"no_bundle": true`. An app that was not bundled can only import its own files.

## More than one machine

Give the app to a bucket on an S3 server that supports conditional writes (tested with RustFS and Cloudflare R2).
Then start BLADE on each machine with that bucket and its own address.

```sh
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
blade deploy app --bucket s3://my-app --endpoint https://ACCOUNT.r2.cloudflarestorage.com
blade serve --host 0.0.0.0 --bucket s3://my-app --endpoint https://ACCOUNT.r2.cloudflarestorage.com \
  --advertise 10.0.0.1:8788
```

Run `blade deploy` again to change the app everywhere. Give it each `--service DIR` too. It takes the same
`--region` and bucket prefix as `serve`. The app and up to 32 services together may have 1024 files and take 16 MiB.
Only the configs and the files the Workers import go to the bucket. Anyone who can write there can change the program.

With `blade serve app --bucket ...` the local app runs until the bucket has one. Each node changes one cell at a time.
Old and new code can call each other meanwhile. Keep their calls and what they write compatible. WebSockets of a cell
that ends close with 1012. A cell has ten seconds to finish its work. If the new app cannot start, the node
goes back to the last one. Deploy that one again before starting more nodes.

Any node answers any request. It works as [Cello](https://github.com/ryuzcorp/cello) does with a bucket:

- **One owner:** every object runs on one node, and the others pass its requests on. Nodes find each other through the
  bucket; there is no other server.
- **Nothing is said before it is safe:** an object's changes go to the bucket as [LTX](https://github.com/superfly/ltx)
  files. An answer, a call or a WebSocket message that depends on a write leaves once the bucket has it. A write
  therefore takes as long as two requests to the bucket. One that only reads does not wait.
- **A node that dies** loses nothing it confirmed. The others take over its objects as they are needed, after about ten
  seconds; after a clean stop at once. Alarms that were due run then.
- **A node that cannot reach the bucket** for 5 to 8 seconds stops, so run it under something that starts it again.

Nodes prove to each other that they know a secret from the bucket, and encrypt what they send with keys of that one
connection (X25519, AES-256-GCM). Nobody has audited Blood's cryptography, so use a private network for `--advertise`
as well. All nodes of a fleet run the same version of BLADE.

What Cello has and this has not: confirming a write once other nodes have it, which is faster than a bucket; moving
objects to spread the load; and loading a large database page by page (here it is downloaded whole, on the first request
after a move).

## How it works

- **`blade serve`** only starts and ends the others. Each gets a `bwrap` jail of its own: no capabilities, no files but
  those named here, no network unless it needs one, and a short list of system calls, any other of which ends it.
  With Ctrl-C or `SIGTERM` the objects in memory are saved first, for up to 12 seconds. When it is killed, all end at once.
- **Front process:** serves HTTP and WebSockets, routes, and has any other process replaced that is silent for 3 seconds.
  Runs no program code. It has no files, and can open no connection but to other nodes.
- **Cell processes:** no network, 2 GB of address space, and only the app and the data of its own objects. A cell holds
  one VM for the worker and one per object, and owns its share of the objects. A full object still reads and deletes.
- **Egress process:** the outbound connections, only if a host is allowed. It can't see the app or its data.
- **Fleet process:** only with a bucket. It has the credentials and copies the app from the bucket. It runs no program code.
- **Storage:** one SQLite file per object. What an event writes until its next `await` is one transaction, committed
  before any answer or call leaves. An event stopped by a limit leaves nothing it had not committed.
- **Events interleave** at every `await`, as on Cloudflare. `blockConcurrencyWhile` holds the others back.
- **Clocks** stand still until the next `await` of I/O, as on Cloudflare.
- **Hibernation:** after 10 idle seconds an object's whole VM, memory included, is saved in its SQLite file and dropped.
  The next event resumes it without running the constructor. A crash can lose memory, but never pair old memory with
  newer storage. New code ignores old snapshots.
- **KV, D1, R2, queues and cron** are Durable Objects of a second program that the app can't touch.

[docs/architecture.md](docs/architecture.md) has the rest, down to the protocol between the processes.

A VM gets 1 second without an `await`, and 64 MB of memory. An SQL statement that takes 0.9 seconds and a regular
expression that searches too long fail with an error that the program can catch. On a laptop: 0.2 ms for a call to an
object that writes a row, 2 ms to create an object, 4 ms to wake one, 60 MB/s into R2. A cell takes 30 MB, and 0.9 MB
more per object in memory.

## Works

- **Packages from npm**, with esbuild. TypeScript without it too.
- **WebAssembly:** `.wasm` files that the app or a package imports, also as `x.wasm?module`; all of WebAssembly 2.0,
  and relaxed SIMD; memory, tables and globals survive hibernation. `@resvg/resvg-wasm`, `yoga-wasm-web`, `sql.js` and
  `@silvia-odwyer/photon` run as they are. It is interpreted: 3 to 7 times slower than workerd.
- **`Intl`**, with the languages, currencies, units and time zones that workerd has. The data is read out of workerd, and
  both are asked the same random questions: rare combinations of options differ.
- **`node:` modules**, with `nodejs_compat` or a compatibility date from 2026-08-04 on: `assert`, `buffer`, `crypto`
  (hashes, HMAC, PBKDF2, HKDF, random, secret keys), `events`, `net` and `tls` (clients), `os`, `path`, `process`,
  `querystring`, `stream`, `string_decoder`, `timers`, `url`, `util`, `zlib` (gzip and deflate) and a few smaller ones,
  with workerd's answers. `AsyncLocalStorage` with `nodejs_als` too. `pg`, `postgres`, `mysql2`, `ioredis` and `redis`
  reach their servers.
- **Workers:** `fetch`, `queue` and `scheduled` handlers, as an object or a `WorkerEntrypoint`; service bindings, with
  `fetch` and RPC, to itself and to other Workers, also with `Symbol.dispose`; `waitUntil`, also after the answer;
  streamed bodies both ways, also into buffers of your own (`mode: "byob"`); `CompressionStream` and `DecompressionStream` (`gzip`, `deflate`, `deflate-raw`); WebSockets,
  incoming, in pairs, and outgoing under the same allowlist as `fetch`; timers; `fetch` and `cloudflare:sockets`, each
  with an allowlist, and `data:` URLs; all of `crypto.subtle` but P-521, with `DigestStream`; `URL` and `URLPattern`;
  `TextDecoder` for UTF-8, UTF-16 and the encodings of one byte per character; `FormData` and `Blob`; `structuredClone`;
  `MessageChannel`; `reportError`; the whole `console`; `caches`, in the memory of one VM.
- **Durable Objects:** RPC with everything a structured clone can carry; `sql.exec`, `kv` and async storage,
  `transaction` and `transactionSync`; alarms; hibernating WebSockets with tags, attachments and automatic answers.
- **KV:** metadata, expiry, listing by prefix. **R2:** ranges, conditions, multipart uploads, MD5. **D1:** `batch`, `exec`,
  sessions.
- **Queues:** batches, delays, retries, dead letter queues. At least once.
- **Cron triggers:** a run that was due while BLADE was down happens once, at the next start.

## Doesn't

- `node:fs`, `http` and the other `node:` modules. A package may import them, and gets an error when it uses one. So do
  `net.createServer` and `tls.createServer`. `node:zlib` has no Brotli, no Zstandard and no dictionaries, and every
  `level` gives the same.
- TLS older than 1.3 for sockets.
- Top-level `await`, and classes that extend `Function`. A `FinalizationRegistry` never calls back. `eval` and
  `new Function` throw, as they do on Cloudflare, so template engines that make code from text need their precompiled form.
- In regular expressions, properties of strings (`\p{RGI_Emoji}`), and `\p{Cs}` never matches. `\p{…}` knows Unicode 16.
- In `Intl`: Persian, calendars other than the Gregorian and the Buddhist, and `v8BreakIterator`. `Segmenter` finds no
  words in Thai, Chinese and Japanese, only characters.
- WebAssembly: threads, exceptions, `promising` and `Suspending`. Of `rules` only `CompiledWasm`. Compiling from
  bytes throws, as on Cloudflare.
- SQL: `RIGHT`, `FULL` and `NATURAL JOIN`, and `ORDER BY` inside a `WITH RECURSIVE`.
- Outbound `fetch`: IPv6, Brotli (it arrives compressed), request bodies over 8 MiB.
- Inbound: TLS and HTTP/2. Put a proxy in front.
- RPC with functions, stubs or streams as arguments.
- Config for anything else: assets, AI, `define`, environments, limits, Durable Objects of
  another Worker (`script_name`), `props` and cron triggers of a bound service, most compatibility flags.
- `crypto.subtle`: P-521, and RSA with less than 2048 bits or another public exponent than 65537.
- `TextDecoder` for Chinese, Japanese and Korean encodings other than Unicode.
- R2's SHA checksums and `ssecKey`. `ignoreSearch` and `ignoreVary` of `caches`.

## Build

With Blood 0.0.22, clang and git, and `musl-dev` for a binary that runs on any Linux:

```sh
./scripts/build.sh [--static]            # makes bin/blade
./tests/e2e.sh                           # about three minutes; also needs curl, jq and python3
./tests/chaos.py SEED SECONDS            # three nodes that fail at random; no confirmed write may get lost
npm --prefix tests/npm ci --ignore-scripts  # once, for the tests with packages
npm --prefix tests/workerd ci --ignore-scripts && node tests/workerd/run.mjs    # against workerd; about a minute
```

`tests/workerd/` runs the same programs on BLADE and on Cloudflare's workerd. The cases in `passing.txt` must give the
same answers, and after a fix `run.mjs --update` adds those that now do. `node tests/node/check.mjs` does it for the
`node:` modules, with Node as the third, `tests/sql/run.py PORT SEED SEEDS` compares random queries
with SQLite, and `tests/wpt/run.sh` runs the official tests of the web platform: what still fails is in its
`failing.txt`, which may only get shorter. The language, WebAssembly and `Intl` are tested in Bless.

What a program sees of the language, the web and Node is mostly Bless's: change it there, then set `bless_commit` in
`scripts/deps.sh`. `BLESS=../bless ./scripts/build.sh` takes that commit from a checkout before it is pushed.

`js/` is what BLADE adds to that runtime: TypeScript that Bless strips the types from when a cell starts. `npm ci && npm run check` checks them. `js/conform.ts` lists what does not have Cloudflare's types yet.

To release, set `VERSION` in `pkg/blade/main.blood`, land it on `main` and push the tag `vVERSION`. CI builds, tests and
publishes.

## Contributors

[@AmeinEskinder](https://github.com/AmeinEskinder) encrypted the links between nodes, wrote `CompressionStream` and the decoding
of `fetch` answers, keeps Blood up to date, and found that an app could read the data of every object when the data
directory was inside the app. Service bindings are his too.

## License

[Apache-2.0](LICENSE). The build fetches Bless, which has parts of PsychoScript and follows Node, web-streams-polyfill and urlpattern-polyfill
(all MIT), and Blood packages under their own licenses. It changes `bsqlite` with [these patches](patches).
