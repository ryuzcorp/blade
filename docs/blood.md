---
title: Workers in Blood
description: Write a Worker and its Durable Objects in Blood, without JavaScript.
group: Use
order: 10
---

A Worker can be written in [Blood](https://blood-lang.org) alone, as Cloudflare allows for Rust. It becomes a WebAssembly
module that runs on BLADE and on Cloudflare. Routes, requests and responses are those of
[bxum](https://github.com/ryuzcorp/bxum); bindings and Durable Objects come from the package `worker`.

You need Blood 0.0.30, and `wasm-ld` from LLVM 23 (package `lld`).

## A first app

`wrangler.json`, whose `main` is a `.blood` file:

```json
{
  "name": "counter",
  "main": "src/main.blood",
  "compatibility_date": "2026-12-01",
  "durable_objects": { "bindings": [{ "name": "COUNTERS", "class_name": "Counter" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Counter"] }]
}
```

`package.blood`:

```blood
Package {
    name: "counter"
    src: "src"
    caps: [.Fs, .Net, .Scheduler]
    deps: [
        Dep { name: "worker", source: .Git { url: "https://github.com/ryuzcorp/blade.git", tag: "v0.1.0-beta.7", path: "pkg/worker" }, caps: [.Fs, .Net, .Scheduler], allow_ffi: true }
        Dep { name: "bxum", source: .Git { url: "https://github.com/ryuzcorp/bxum.git", tag: "v0.7.0", path: "pkg/bxum" }, caps: [.Fs, .Net, .Scheduler] }
    ]
    ffi: Ffi { symbols: ["worker"] }
}
```

`src/main.blood`:

```blood
namespace counter

struct Counter { state: worker.State, seen: u64 }

@export("worker")
pub fn main() needs { worker.Host } {
    provide { worker.Live } {
        worker.run { mut w =>
            w.fetch { mut r =>
                r.get("/{name}", { (name: bxum.Path<str>) -> Result<bxum.Response, worker.Error> => try {
                    worker.objects("COUNTERS")?.named(name.value)?.fetch(worker.Request.get("https://counter/"))?.into_response()
                } })
            }
            w.object("Counter", { state => Counter { state, seen: 0 } }, { mut counter, mut on =>
                on.fetch { mut r => r.get0("/", { => counter.seen += 1; "${counter.seen}\n" }) }
            })
        }
    }
}
```

```sh
blood pkg lock
blade serve .
curl localhost:8787/me
```

[`examples/blood`](../examples/blood/src/main.blood) has a route for every kind of binding, and an object with storage, SQL, an
alarm and WebSockets.

## How to write one

- **It reads top to bottom.** A call that waits for the host suspends the module, with WebAssembly's JavaScript Promise
  Integration, so there is no `await` and no callback. [artery](https://github.com/matthewp/artery) showed the way.
- **An object is a struct.** What it holds stays in memory between events, also while BLADE has it on the disk. It gets one
  event at a time: the next one waits until the handler is done, where JavaScript objects would take turns at every `await`.
- **A Worker's requests don't wait for each other.** Each that overlaps with others has an instance of the module to itself,
  so what a handler keeps outside of an object is not shared by all requests.
- **Handlers of `w`:** `fetch`, `scheduled`, `queue`, `email`, `tail` and `object`. Those of an object: `fetch`, `message`, `closed` and
  `alarm`.
- **Bindings** go by their names: `worker.kv`, `bucket`, `d1`, `queue`, `objects`, `service`, `workflow`, `send_email`,
  `version`, `mtls`, `hyperdrive`, `loader`, `artifacts`, `oidc`, `federated`, `text`, `within_limit`, `write_point`
  and `run_model`. Caches are `worker.default_cache` and `worker.open_cache`. For anything else,
  `worker.binding(name)?.wait(method, args)` calls a method of the host's object.
- **Failures** of the host are a `worker.Error`. A handler that returns one answers with status 500, and the log has the
  message. A trap does the same, with the names of Blood's functions in its stack; an object then begins anew from what
  it has stored.
- **Streams** are bxum's: `r.sse`, `r.stream` and `r.receive`. A file from R2 and the response of a `fetch` pass through without
  their bytes coming into the module.

Not there: files, and routes that take over the connection (`r.turns`, bxum's own WebSockets). Blood builds no package below a
directory called `tests`.

## On Cloudflare

```sh
blade build . --out build
cd build && npx wrangler deploy
```

`build` has the module, 360 lines of JavaScript around it and the config. If the app has static assets, add
`--assets ../DIRECTORY`.

## Speed

BLADE interprets WebAssembly, so a small route costs more than in JavaScript, where most of the work is BLADE's own: about
0.2 ms, against 0.05 ms for the same route in Hono. Cloudflare compiles it.
