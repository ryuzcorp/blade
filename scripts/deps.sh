#!/usr/bin/env bash
# Stages `bsqlite`, `http` and `tls` of Blood, which we patch. Bless is a dependency like others: scripts/use-bless.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

commit=c28f09053cb2fdabfd3bd6ee6aa8222ad3614309 # v0.0.30

pin="$commit $(cat scripts/deps.sh patches/* | sha256sum)"

if [[ -f vendor/.pin && "$(cat vendor/.pin)" == "$pin" ]]; then exit 0; fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git init -q "$stage"
# GitHub sometimes refuses a public repository to a machine of its own.
for wait in 5 20 0; do git -C "$stage" fetch -q --depth=1 https://github.com/anomalyco/blood.git "$commit" && break; sleep $wait; done
[[ "$(git -C "$stage" rev-parse FETCH_HEAD)" == "$commit" ]]

rm -rf vendor && mkdir vendor
git -C "$stage" archive "$commit" pkg/bsqlite pkg/http pkg/tls | tar xf - -C vendor --strip-components=1
# Its C interface.
rm -rf vendor/bsqlite/cabi
# What only its tests need is a package that Blood can fetch.
sed -i 's|Dep { name: "verify" }|Dep { name: "verify", source: .Blood }|' vendor/{bsqlite,tls}/package.blood
sed -i 's|"pkg/|"vendor/|g' vendor/{http,tls,tls/io}/package.blood
sed -i -E 's/Dep \{ name: "(html|schedule|verify)"/&, source: .Blood/' vendor/http/{,tls/}package.blood
for patch in patches/*.patch; do patch -s -F0 --no-backup-if-mismatch -d vendor -p1 <"$patch"; done
# Bless brings the `tls` that everyone has, so ours is `keyless`. The names in the first list belong to variables called `tls`.
sed -i -E 's/name: "tls(\.io)?"/name: "keyless\1"/' vendor/{tls,tls/io,http,http/tls}/package.blood
find vendor/tls vendor/http -name '*.blood' ! -name package.blood -print0 | xargs -0 sed -i -E \
    's/^namespace tls\b/namespace keyless/; s/(^|[^A-Za-z0-9_."\/-])tls\.(state|scheme|host|port|target|listener|now_ms|server|write_ms|handshake_timeout_ms)\b/\1TLS.\2/g; s/(^|[^A-Za-z0-9_."\/-])tls\.([A-Za-z_])/\1keyless.\2/g; s/\bTLS\.(state|scheme|host|port|target|listener|now_ms|server|write_ms|handshake_timeout_ms)\b/tls.\1/g'
echo "$pin" > vendor/.pin
