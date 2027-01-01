#!/usr/bin/env bash
# Builds bin/blade. Needs Blood 0.0.30, clang, git and Nub. `--static` makes the binary of a release: it runs on any Linux, and is
# optimized by what a first build ran, see scripts/train.sh. That needs clang, lld and llvm 23, and musl-dev.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/prepare.sh
mkdir -p bin
if [[ ${1:-} == --static ]]; then
    TRAIN=./scripts/train.sh node_modules/bless/scripts/release.sh --target "$(uname -m)-unknown-linux-musl" blade.main bin/blade
else
    blood build blade.main -o bin/blade
fi
