<div align="center">

<img src="docs/cover.jpg" alt="Blade" width="720">

**Run Durable Objects on your own Linux machine.**

[Website](https://blade.bloodpkgs.org) · [Get started](#get-started) · [What works](docs/compatibility.md) · [Workers in Blood](docs/blood.md)

</div>

> [!WARNING]
> **BLADE is a proof of concept in beta. Nobody has audited it.**
> Programs are jailed and limited, but run only code you trust, and don't put it on the internet.

BLADE is a runtime for Durable Objects, written in [Blood](https://blood-lang.org). Programs run in
[Bless](https://github.com/ryuzcorp/bless), a JavaScript interpreter in Blood too. There is no V8, JavaScriptCore or Bun.

- **Objects keep their memory.** After 10 idle seconds an object is saved to its SQLite file, variables included, and the
  next request goes on from there.
- **Writes are on the disk before you get the answer.** Writes that come together share the wait.
- **Every process has a jail of its own**, and an app reaches only the hosts that you name.
- **One machine or several**, which then [share an S3 bucket](docs/fleet.md).

Work that keeps the processor busy takes several times as long as on Cloudflare, where V8 runs JavaScript faster.
Work with data and connections does not.

## Get started

Linux on x86-64 or arm64, with `bwrap` (package `bubblewrap`) and `prlimit` (`util-linux`). With
[mise](https://mise.jdx.dev):

```sh
mise use -g 'github:ryuzcorp/blade[prerelease=true]@0.1.0-beta.9'
```

Or into `/usr/local/bin` or `~/.local/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/ryuzcorp/blade/main/scripts/install.sh | sh -s -- --beta
```

Both check the download against the release's `SHA256SUMS`. `gh attestation verify FILE --repo ryuzcorp/blade` shows
that a file was built here. There are only betas so far; both commands ask for the newest unless you name one.

If `bwrap` reports "no permissions", the system forbids user namespaces, as Ubuntu 24.04 and containers do. On Ubuntu:
`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`. That permits them for every program.

Serve the counter example:

```sh
blade serve examples/counter             # http://127.0.0.1:8787
curl localhost:8787/
curl localhost:8787/increment
```

An app is a directory with a Worker in JavaScript or TypeScript and a `wrangler.json`. See the
[quick start](docs/quickstart.md), [command line](docs/cli.md), [configuration](docs/configuration.md) and
[how it works](docs/how-it-works.md).

## Examples

### Count with a Durable Object

`examples/counter` holds a Worker with an object that counts, in memory and in SQLite. Its manifest:

```json
{
  "name": "counter",
  "main": "worker.js",
  "durable_objects": { "bindings": [{ "name": "COUNTER", "class_name": "Counter" }] }
}
```

The object writes each hit to disk and keeps its own count in a variable, which survives hibernation:

```js
increment() {
  this.seen++;
  this.ctx.storage.sql.exec("INSERT INTO hits(at) VALUES (?)", Date.now());
  return this.stats();
}
```

```sh
$ curl localhost:8787/increment
{"stored":1,"inMemory":1,"alarms":0}
```

A second call answers `{"stored":2,"inMemory":2,"alarms":0}`. The `stored` rows live in SQLite;
`inMemory` lives in the object, also after 10 idle seconds put it to sleep.

### The same in Blood

`examples/blood` is a Worker in Blood with KV, R2, D1, queues, rate limits, analytics and AI. One route:

```rust
r.get("/kv/{key}", { (key: bxum.Path<str>) -> Result<Option<str>, worker.Error> => try {
    worker.kv("NOTES")?.get(key.value)?
} })
```

Served with `blade serve examples/blood --port 8900`:

```sh
$ curl -X PUT localhost:8900/kv/hello --data-binary "world"
stored
$ curl localhost:8900/kv/hello
world
$ curl -X POST localhost:8900/notes --data-binary "first"
note 1
$ curl localhost:8900/notes
[{"id":1,"text":"first"}]
```

The `notes` table is made on the first POST, so a GET before any POST fails. See
[Workers in Blood](docs/blood.md) for the whole API.

## Bindings and runtime

| Binding | What works |
|---|---|
| Durable Objects | SQLite storage, alarms, KV facets, child facets, RPC, WebSocket hibernation |
| KV | Metadata, expiry, listing by prefix |
| R2 | Ranges, conditions, multipart uploads, checksums, server-side encryption |
| D1 | `batch`, `exec`, causal sessions |
| Queues | At-least-once delivery, Worker batches, [HTTP pull](docs/cli.md#pulling-messages) |
| Cron | Per app and per service; a run missed while down happens once at the next start |
| Workflows | Durable steps, retries, timeouts, sleep, event waits |
| Assets | `GET` and `HEAD` with ranges, `_redirects`, `_headers`, `run_worker_first` |
| Service bindings | `fetch` and RPC to itself and other Workers |
| Secrets and vars | Plain vars, local secret files, OIDC tokens, federated credentials |
| Hyperdrive | Postgres with password, MD5 or SCRAM auth; MySQL as a TCP tunnel |
| Email | `cloudflare:email` sends, rejection, forwarding, replies |
| Workers AI | `run_model` against a stub or a real gateway |
| Analytics Engine | `write_point` datasets |
| Rate limits | Simple limits per binding |
| Tail workers | `tail` handlers on requests, and `trace` events |

Beyond bindings: inbound TLS 1.3 with HTTP/2, `node:` modules behind `nodejs_compat`, WebAssembly 2.0,
`Intl` with workerd's data, `fetch` with client certificates, and `HTMLRewriter` with async handlers.
All of this is listed per API in [what works](docs/compatibility.md).

`tests/workerd/passing.txt` lists 600 passing workerd conformance cases. `tests/e2e.sh` runs the built binary
against real processes and files, and covers every promise this README and `docs` make. `tests/wpt` and
`tests/node` hold Web Platform and Node subsets.

On a laptop with an NVMe disk: 0.1 ms for a call to an object that reads 20 rows, 1 ms for one that writes,
which is how long the disk takes, 4 ms to create an object, 0.5 ms to wake one, 60 MB/s into R2. A cell takes
26 MB, and 0.3 MB more per object in memory. See [performance](docs/performance.md) for the workerd comparison:

![BLADE and workerd compared: latency, memory and throughput](docs/bench.svg)

## Repository

| Directory | Contents |
|---|---|
| [`js/`](js/) | The runtime in TypeScript: bindings, loader, HTTP, crypto, queues, cron |
| [`pkg/`](pkg/) | The runtime in Blood: cells, workers, storage, fleet, keeper, egress |
| [`docs/`](docs/) | Guides, including the [compatibility list](docs/compatibility.md) and [architecture](docs/architecture.md) |
| [`examples/`](examples/) | `counter` in JavaScript, `blood` in Blood |
| [`tests/`](tests/) | End-to-end parts, workerd cases, WPT and Node subsets |
| [`scripts/`](scripts/) | `build.sh` makes `bin/blade`; `install.sh` installs a release |
| [`patches/`](patches/) | Changes to Bless, `http` and `bsqlite` |
| [`vendor/`](vendor/) | Third-party Blood packages the build fetches |

With Blood 0.0.25, clang and git: `./scripts/build.sh` makes `bin/blade`, and `./tests/e2e.sh` tests it.
[Contributing](docs/contributing.md) has the rest.

## Contributors

[@AmeinEskinder](https://github.com/AmeinEskinder) encrypted the links between nodes, wrote `CompressionStream`
and service bindings, keeps Blood up to date, and found that an app could read every object's data when the data
directory was inside the app.

## Issues and license

Bug reports and ideas are welcome in [issues](https://github.com/ryuzcorp/blade/issues).

[Apache-2.0](LICENSE). The build fetches Bless, which has parts of PsychoScript and follows Node,
web-streams-polyfill and urlpattern-polyfill (all MIT), and Blood packages under their own licenses. It changes
Bless, `http` and `bsqlite` with [these patches](patches).
