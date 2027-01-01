#!/usr/bin/env bash
# Embeds js/ and the runtime of Bless in the binary: Blood has no way to include a file, so this writes js.blood.
# scripts/prepare.sh does it when Bless is there.
set -euo pipefail
cd "$(dirname "$0")/.."

# In dependency order: a class must come after the one it extends.
runtime=(web clone base streams form jsg headers wire events performance websocket sockets http eventsource html assets cache storage object tail workers loader bindings ai capability rpc pipeline stores workflow workflow_steps kv r2 d1 queue metrics email scheduled context intl facets container fs modules standards iterators report timers main)
system=(system/classes system/queue system/schedule system/cron system/blobs system/cache system/kv system/r2 system/d1 system/gitproto system/artifacts system/metrics system/start)
# The node: modules, as app.blood's node_source names them: one constant per module, so that a
# program holds only the modules it imports. Files under internal/ are shared pieces that no app
# may import; their constants carry the INTERNAL_ mark.
node=(buffer events util path posix path_win32 assert strict url querystring string_decoder process timers promises os diagnostics_channel punycode constants crypto
    stream stream_promises stream_consumers stream_web util_types zlib net tls fs fs_promises http https)
nodeinternal=(cloudflare fs http addresses asymmetric key_encoding errors codes system host path assert_error equal callable inspect types events next_tick buffer querystring url
    stream_state stream_finished stream_readable stream_writable stream_duplex stream_web stream_pipeline stream_operators)
nodeconst() {
    case $1 in
        strict) printf STRICT ;; posix) printf POSIX ;; promises) printf PROMISES ;;
        string_decoder) printf STRING_DECODER ;; diagnostics_channel) printf DIAGNOSTICS_CHANNEL ;;
        *) printf '%s' "$1" | tr 'a-z' 'A-Z' ;;
    esac
}

out=pkg/cell/js.blood
new=$(mktemp)
gluetmp=$(mktemp -d)
trap 'rm -f "$new"; rm -rf "$gluetmp"' EXIT

constant() {
    local name=$1
    shift
    echo "priv const $name: str = r####\""
    for file in "$@"; do
        if [[ -e js/$file.ts ]]; then cat "js/$file.ts"; else cat "node_modules/bless/js/$file.ts"; fi
    done
    echo '"####'
}
{
    echo '/// Written by scripts/js.sh. Do not edit.'
    echo 'namespace cell'
    echo
    echo '/// Which engine this is.'
    echo "priv const ENGINE_PIN: str = \"$(cat package.lock vendor/.pin | sha256sum | cut -c1-16)\""
    echo
    echo '/// What every VM of an app starts with, before the modules of the program.'
    constant RUNTIME_JS open "${runtime[@]}" global webidl crypto close
    echo
    echo '/// The program of the built-in objects, up to the call that starts it.'
    constant SYSTEM_JS "${runtime[@]}" "${system[@]}"
    echo
    echo '/// The node: modules, one per constant; a program holds only the ones it imports.'
    for name in "${node[@]}"; do constant "NODE_$(nodeconst "$name")_JS" "node/$name"; done
    for name in "${nodeinternal[@]}"; do constant "NODE_INTERNAL_$(nodeconst "$name")_JS" "node/internal/$name"; done
} >"$new"
# An unchanged file keeps its time stamp and its place in the compiler's cache.
cmp -s "$new" "$out" || cp "$new" "$out"

# The glue of Workers in Blood, for hosts that take no TypeScript. `nub run check` checks its types.
glueout=pkg/blade/blood_js.blood
node_modules/.bin/tsc js/blood.ts --target es2022 --module es2022 --noCheck --outDir "$gluetmp"
{
    echo '/// Written by scripts/js.sh. Do not edit.'
    echo 'namespace blade'
    echo
    echo '/// The Blood worker glue, as plain JavaScript.'
    echo 'priv const BLOOD_JS: str = r####"'
    cat "$gluetmp/blood.js"
    echo '"####'
} >"$gluetmp/blood_js.blood"
cmp -s "$gluetmp/blood_js.blood" "$glueout" || cp "$gluetmp/blood_js.blood" "$glueout"
