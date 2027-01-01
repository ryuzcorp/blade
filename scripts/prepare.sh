#!/usr/bin/env bash
# Fetches and writes what the sources need before anything is built. Needs Blood 0.0.30, Nub and git.
set -euo pipefail
cd "$(dirname "$0")/.."
./scripts/deps.sh
[[ -n ${BLESS-} || node_modules/.modules.yaml -nt nub.lock ]] || nub ci --ignore-scripts
. scripts/bless.sh
blood pkg fetch ${BLESS:+--offline}
./scripts/js.sh
