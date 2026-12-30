# What the parts share. `$port` and the 19 after it are the part's own.
work=$(mktemp -d)
: >"$work/log"
failed=0
front=""

start() { # app [flags...]
    local app=$1
    shift
    # The ceiling is not a behavior: apps still run under their own limits (default one
    # CPU-second). Suites that burn real CPU (node) raise their own wrangler instead.
    ./bin/blade serve "$app" --port "$port" --data "$work/data" --max-cpu-ms 10000 "$@" >>"$work/log" 2>&1 &
    front=$!
    # A Worker in Blood is compiled first, which takes its time on a machine that never did.
    for _ in $(seq 2400); do
        curl -s -o /dev/null "localhost:$port/up" && return
        kill -0 "$front" 2>/dev/null || break
        sleep 0.05
    done
    echo "blade did not start"; cat "$work/log"; exit 1
}
fresh() { # app [flags...]: the same on an empty data directory
    crash
    rm -rf "$work/data"
    start "$@"
}
# Everything below the front process that runs `blade ROLE`.
processes() { # role
    local all=$front level=$front
    while level=$(pgrep -d, -P "$level"); do all+=,$level; done
    ps -o pid=,args= -p "$all" | awk -v role="$1" '$2 ~ /blade$/ && $3 == role {print $1}'
}
crash() { # everything, at once, without a chance to save
    [[ -n $front ]] || return 0
    # The cells first: one that sees the link close still saves its objects.
    kill -9 $(processes cell) $(processes egress) "$front" 2>/dev/null
    wait "$front" 2>/dev/null
    front=""
}
stop() { kill "$front"; wait "$front" 2>/dev/null; front=""; } # saves idle objects
get() { curl -s -m 60 "localhost:$port/$1"; }
check() { # name got want
    if [[ $2 == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1"; echo "      got:  $2"; echo "      want: $3"; tail -4 "$work/log" | cut -c1-300 | sed "s/^/      log:  /"; failed=1; fi
}
# Checks an app whose answer is `{name: "ok" or what went wrong}`.
check_app() { # name path
    local answer name result; answer=$(get "$2")
    if ! jq -e 'type == "object" and length > 0' >/dev/null 2>&1 <<<"$answer"; then check "$1" "$answer" "a list of checks"; return; fi
    while IFS=$'\t' read -r name result; do check "$1: $name" "$result" ok; done < <(jq -r 'to_entries[] | [.key, .value] | @tsv' <<<"$answer")
}
server=
trap 'crash; kill $server 2>/dev/null; rm -rf "$work"' EXIT

ipv6_available() {
    local status=0
    node tests/ipv6.mjs --probe || status=$?
    if [[ $status != 0 && $status != 77 ]]; then exit "$status"; fi
    [[ $status == 0 ]]
}
