#!/usr/bin/env bash
# Packs bin/blade, made by `build.sh --static`, into dist/ as a release has it.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(bin/blade --version | cut -d' ' -f2)
case $(uname -m) in
    x86_64) arch=amd64 ;;
    aarch64) arch=arm64 ;;
    *) echo "no release for $(uname -m)" >&2; exit 1 ;;
esac
if ! file bin/blade | grep -q 'statically linked'; then echo "bin/blade is not static" >&2; exit 1; fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp bin/blade LICENSE "$stage/"
blood=$(dirname "$(realpath "$(command -v blood)")")
# Everything that is linked into the binary.
for part in "PsychoScript:vendor/psychoscript/LICENSE" "Blood:$blood/LICENSE" "Blood's own parts:$blood/THIRD-PARTY-NOTICES.md" \
    "Unicode data:$blood/UNICODE-LICENSE.txt" "musl:/usr/share/doc/musl-dev/copyright"; do
    printf '==== %s\n\n' "${part%%:*}"
    cat "${part#*:}"
    echo
done >"$stage/THIRD-PARTY.txt"

mkdir -p dist
name=blade-$version-linux-$arch.tar.gz
tar -C "$stage" --owner=0 --group=0 --mode=u+rwX,go+rX,go-w -czf "dist/$name" blade LICENSE THIRD-PARTY.txt
(cd dist && sha256sum "$name" >"SHA256SUMS-$arch")
echo "dist/$name"
