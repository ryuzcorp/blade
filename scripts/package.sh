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
for part in "Bless:node_modules/bless/LICENSE" "PsychoScript:node_modules/bless/pkg/bless/LICENSE" "What Bless follows:node_modules/bless/THIRD-PARTY.md" \
    "Blood:$blood/LICENSE" "Blood's own parts:$blood/THIRD-PARTY-NOTICES.md" \
    "Unicode data:$blood/UNICODE-LICENSE.txt" "musl:/usr/share/doc/musl-dev/copyright"; do
    printf '==== %s\n\n' "${part%%:*}"
    cat "${part#*:}"
    echo
done >"$stage/THIRD-PARTY.txt"

mkdir -p dist
name=blade-$version-linux-$arch.tar.gz
tar -C "$stage" --owner=0 --group=0 --mode=u+rwX,go+rX,go-w -czf "dist/$name" blade LICENSE THIRD-PARTY.txt
init_name=blade-init-$version-linux-$arch
init_flags=(-O2 -static -Wall -Wextra -Werror -pthread)
if [[ $arch == amd64 ]]; then init_flags+=(-march=x86-64); fi
cc "${init_flags[@]}" pkg/container/init/blade-init.c -o "dist/$init_name"
chmod 755 "dist/$init_name"
(cd dist && sha256sum "$name" "$init_name" >"SHA256SUMS-$arch")
echo "dist/$name"
echo "dist/$init_name"
