---
title: Quick start
description: Install BLADE, write a Durable Object that counts, and serve it.
group: Start
order: 1
---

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
after it came out, unless you name it: `'github:ryuzcorp/blade[prerelease=true]@0.1.0-beta.9'`.

If `bwrap` has "no permissions", the system forbids user namespaces, as Ubuntu 24.04 and containers do. On Ubuntu:
`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`. That permits them for every program.

## A first app

An app is a directory with a Worker and a `wrangler.json`. Make one with an object that counts:

`counter/wrangler.json`:

```json
{
  "name": "counter",
  "main": "worker.js",
  "durable_objects": { "bindings": [{ "name": "COUNTER", "class_name": "Counter" }] }
}
```

`counter/worker.js`:

```js
import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS visits (at INTEGER)");
  }
  visit() {
    this.ctx.storage.sql.exec("INSERT INTO visits VALUES (?)", Date.now());
    return this.ctx.storage.sql.exec("SELECT count(*) AS n FROM visits").one().n;
  }
}

export default {
  async fetch(request, env) {
    const name = new URL(request.url).pathname;
    return Response.json({ name, visits: await env.COUNTER.getByName(name).visit() });
  },
};
```

## Serve it

```sh
blade serve counter
curl localhost:8787/home      # {"name":"/home","visits":1}
curl localhost:8787/home      # {"name":"/home","visits":2}
```

Each path is an object of its own, with its own SQLite file in `counter/.blade`. Stop BLADE, start it again, and the
count goes on.

TypeScript works as it is. For packages from npm, see [Packages](packages.md). For bindings such as KV, D1 and R2, see
[Configuration](configuration.md).
