#!/usr/bin/env bash
# Builds bin/blade. Needs Blood 0.0.19, clang and git. `--static` makes the binary of a release, which
# runs on any Linux, and needs musl-dev too.
set -euo pipefail
cd "$(dirname "$0")/.."
target=()
if [[ ${1:-} == --static ]]; then target=(--target "$(uname -m)-unknown-linux-musl"); fi
./scripts/deps.sh
blood pkg fetch
mkdir -p bin
./scripts/js.sh
blood check
blood build blade.main -o bin/blade "${target[@]}"
