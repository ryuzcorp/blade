---
title: Contributing
description: Building, checking and testing BLADE.
group: Project
order: 13
---

With Blood 0.0.30, clang, git and [Nub](https://nubjs.com). The binary of a release (`--static`) runs on any Linux and is optimized by what a first build
runs in `tests/training`; it needs clang, lld and llvm 23, and `musl-dev`:

```sh
nub ci --ignore-scripts                  # once; with `-C tests/npm` for the tests with packages, `-C tests/workerd` for workerd
nub run bless                            # once: the Bless that runs our own scripts, in .bless/
./scripts/build.sh [--static]            # makes bin/blade
./scripts/check.sh                       # check and lint
./tests/e2e.sh                           # a minute and a half; also needs curl, jq and python3; `e2e.sh limits` runs tests/e2e/limits.sh
./tests/bench/run.py 5 result.json       # against workerd, a quarter of an hour; `chart.py` draws docs/bench.svg from it
./tests/chaos.py SEED SECONDS [peers]    # three nodes that fail at random; no confirmed write may get lost
.bless/bless tests/workerd/run.mjs       # against workerd; about a minute
```

`tests/workerd/` runs the same programs on BLADE and on Cloudflare's workerd. The cases in `passing.txt` must give the
same answers, and after a fix `run.mjs --update` adds those that now do. `node tests/node/check.mjs` does it for the
`node:` modules, with Node 24 as the third, the one script that Node itself runs. It also exchanges Zstandard frames and signatures with Node.
`tests/sql/run.py PORT SEED SEEDS` compares random queries
with SQLite, and `tests/wpt/run.sh` runs the official tests of the web platform: what still fails is in its
`failing.txt`, which may only get shorter. The language, WebAssembly and `Intl` are tested in Bless.

What a program sees of the language, the web and Node is mostly [Bless](https://bless.bloodpkgs.org)'s, a dependency like
others: Blood takes its packages from a release, Nub its TypeScript. Change it there, and `scripts/use-bless.sh 0.1.0-beta.8`
sets the release everywhere here. To try a change before its release, give the tag to a commit of your checkout and name that
in `BLESS`: `BLESS=../bless scripts/use-bless.sh 0.1.0-beta.8`, then `BLESS=../bless ./scripts/build.sh`.

`js/` is what BLADE adds to that runtime: TypeScript that Bless strips the types from when a cell starts. `nub run check` checks them. `js/conform.ts` lists what does not have Cloudflare's types yet.

To release, set `VERSION` in `pkg/blade/main.blood`, land it on `main` and push the tag `vVERSION`. CI builds, tests and
publishes.

## The documentation

It is this folder, the README and the comments in the sources, made with [blud](https://blud.bloodpkgs.org) and deployed from `main`.
The changelog is made of the releases. After `./scripts/prepare.sh`:

```sh
blud build        # makes site/, open site/index.html
```
