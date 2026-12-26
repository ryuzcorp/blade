#!/usr/bin/env bash
# Runs the built binary against real processes and files: every promise the README makes.
set -uo pipefail
cd "$(dirname "$0")/.."
port=${PORT:-8791}
work=$(mktemp -d)
failed=0
front=""

start() { # app [flags...]
    local app=$1
    shift
    ./bin/blade serve "$app" --port "$port" --data "$work/data" "$@" >>"$work/log" 2>&1 &
    front=$!
    for _ in $(seq 200); do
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
    kill -9 "$front" $(processes cell) $(processes egress) 2>/dev/null
    wait "$front" 2>/dev/null
    front=""
}
stop() { kill "$front"; wait "$front" 2>/dev/null; front=""; } # saves idle objects
get() { curl -s -m "${2:-20}" "localhost:$port/$1"; }
check() { # name got want
    if [[ $2 == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1"; echo "      got:  $2"; echo "      want: $3"; failed=1; fi
}
# Checks an app whose answer is `{name: "ok" or what went wrong}`.
check_app() { # name path [seconds]
    local answer; answer=$(get "$2" "${3:-20}")
    if ! jq -e 'type == "object" and length > 0' >/dev/null 2>&1 <<<"$answer"; then check "$1" "$answer" "a list of checks"; return; fi
    while IFS=$'\t' read -r name result; do check "$1: $name" "$result" ok; done < <(jq -r 'to_entries[] | [.key, .value] | @tsv' <<<"$answer")
}
server=
trap 'crash; kill $server 2>/dev/null; rm -rf "$work"' EXIT

echo "# units"
check "blood test" "$(BLOOD_NO_VERDICT_CACHE=1 blood test --engine native pkg/wire pkg/egress pkg/ltx pkg/delta pkg/bucket pkg/fleet pkg/config pkg/storage pkg/cell pkg/front pkg/keeper pkg/handover 2>&1 | grep -o 'passed=.*')" "passed=65 failed=0 skipped=0 refused=0"

echo "# config"
tests/config.sh "$port" || failed=1

echo "# counter"
fresh examples/counter
check "worker answers" "$(get "")" "hello from blade"
get increment >/dev/null; get increment >/dev/null
check "counts" "$(get increment)" '{"stored":3,"inMemory":3,"alarms":0}'
check "objects are separate" "$(get increment/other)" '{"stored":1,"inMemory":1,"alarms":0}'
get alarm >/dev/null; sleep 1.6
check "alarm fires" "$(get stats)" '{"stored":3,"inMemory":3,"alarms":1}'

crash; start examples/counter
check "kill -9: storage stays, memory goes" "$(get stats)" '{"stored":3,"inMemory":0,"alarms":1}'

get increment >/dev/null; sleep 12
check "object hibernated" "$(grep -c 'hibernated Counter/' "$work/log" | awk '{print ($1 > 0)}')" 1
crash; start examples/counter --cells 3
check "hibernation outlives every process, and a new number of cells" "$(get stats)" '{"stored":4,"inMemory":1,"alarms":1}'
get increment >/dev/null
crash; start examples/counter
check "a used snapshot never comes back" "$(get stats)" '{"stored":5,"inMemory":0,"alarms":1}'

check "infinite loop is stopped" "$(get loop)" "Internal error"
check "regex bomb ends" "$(get regex | grep -cE 'Internal error|was stopped|false')" 1
check "an unfinished turn leaves nothing" "$(get half; get stats)" $'Internal error\n{"stored":5,"inMemory":0,"alarms":1}'

# Not even a process that hangs outlives blade, or it would keep the data.
slow=$(processes cell | head -1); kill -STOP "$slow"; kill -9 "$front"; wait "$front" 2>/dev/null
for _ in $(seq 40); do kill -0 "$slow" 2>/dev/null || break; sleep 0.05; done
check "a cell that hangs ends with blade" "$(kill -0 "$slow" 2>&1 | grep -c 'No such process')" 1
start examples/counter --cells 2
check "and leaves the data to the next one" "$(get stats)" '{"stored":5,"inMemory":0,"alarms":1}'
check "one blade per data directory" "$(timeout 20 ./bin/blade serve examples/counter --port 0 --data "$work/data" 2>&1 | sort -u)" "blade: Another blade uses this data directory"

get alarm >/dev/null; crash; sleep 1.2; start examples/counter --cells 2; sleep 0.5
check "alarm set before a crash fires after it" "$(get stats)" '{"stored":5,"inMemory":0,"alarms":2}'

for app in tests/apps/*/; do
    app=${app%/}
    name=$(basename "$app")
    echo "# $name"
    fresh "$app"
    # Storage writes and reads tens of MB over many turns in a single request.
    seconds=20
    if [[ $name == storage ]]; then seconds=80; fi
    check_app "$name" "" "$seconds"
    check_app "$name again" "" "$seconds"
    if grep -q after-restart "$app/worker.js"; then
        crash; start "$app"
        check_app "$name after a crash" after-restart
    fi
done

echo "# sql"
crash
tests/sql/run.py "$port" 1 10 || failed=1

echo "# services"
fresh tests/services/main --service tests/services/auth
check_app services ""
check_app "services again" ""

echo "# npm"
if [[ -d tests/npm/node_modules ]]; then
    fresh tests/npm
    check_app npm ""
    fresh tests/npm/wasm --cells 1
    for name in resvg yoga sql photon; do check_app "npm wasm" "$name"; done
else
    echo "skipped: npm --prefix tests/npm ci --ignore-scripts"
    [[ -z ${CI:-} ]] || failed=1
fi

echo "# context: async storage, hibernation and isolation"
fresh tests/apps/context
check_app "context" ""
check_app "context again" ""
echo_port=$((port + 2))
python3 tests/fetch/server.py "$echo_port" &
echo_server=$!
for _ in $(seq 100); do curl -s -o /dev/null "127.0.0.1:$echo_port/up" 2>/dev/null || curl -s -o /dev/null "127.0.0.1:$echo_port/" && break; sleep 0.05; done
fresh tests/apps/context --allow-fetch 127.0.0.1
check "context fetch" "$(get "fetch-echo?port=$echo_port" | jq -r .back | cut -d'|' -f1 | head -1)" fetch
python3 -c "
import sys; sys.path.insert(0, 'tests')
from websocket import Socket
s = Socket($port, '/ws-ctx')
assert s.status == 101, s.status
s.send(b'hi')
got = s.receive()
assert got == (1, b'seen:empty'), got
print('a socket event starts empty')
" || failed=1
seq 1 200 | xargs -P 200 -I{} sh -c 'curl -s -m 80 "localhost:'$port'/iso?tag={}"' >"$work/iso"
check "200 concurrent requests" "$(grep -o 'ok.:true' "$work/iso" | wc -l | tr -d ' ')" 200
check "200 distinct stores" "$(grep -o 'tag.:[0-9]*' "$work/iso" | sort -u | wc -l | tr -d ' ')" 200
check "no leaks" "$(grep -o bad "$work/iso" | wc -l | tr -d ' ')" 0
kill "$echo_server"; wait "$echo_server" 2>/dev/null
fresh tests/apps/context
check_app "context keeps" keep
stop; start tests/apps/context
check_app "context kept" kept

echo "# values of the language, after memory was saved and loaded"
fresh tests/apps/kept
check_app "values keep" keep
stop; start tests/apps/kept
check_app "values kept" kept

echo "# wasm, after memory was saved and loaded"
fresh tests/apps/wasm
check_app "wasm keeps" ""
stop; start tests/apps/wasm
check_app "wasm kept" after-hibernate
for i in 0 1 2 3 4 5 6; do check_app wasm "hostile/$i"; done
for loop in spin spin-js spin-table; do
    check "wasm: an endless loop of calls ends: $loop" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "localhost:$port/$loop")" 500
done
check "wasm: the cells never got stuck" "$(grep -c 'is stuck' "$work/log")" 0

echo "# cron"
cp -r tests/cron "$work/cron"
{ cat js/system/schedule.ts; echo 'export { _nextRun, _parseCron };'; } >"$work/cron/schedule.ts"
fresh "$work/cron"
check_app cron ""
for _ in $(seq 70); do [[ $(get runs | jq length) -ge 2 ]] && break; sleep 1; done
check "a run that fails is made again" "$(get runs)" '[["* * * * *",0],["* * * * *",0]]'

echo "# fetch"
python3 tests/fetch/server.py 8790 &
server=$!
for _ in $(seq 100); do curl -s -o /dev/null localhost:8790/length && break; sleep 0.05; done
fresh tests/fetch --allow-fetch localhost
check_app fetch ""
for path in proxy again manual; do
    check "a client can read what was compressed: $path" "$(curl -s --compressed "localhost:$port/$path" || echo "curl: $?")" "$([[ $path = manual ]] && echo by hand || echo compressed text)"
done
fresh tests/fetch --allow-fetch '*'
check "* does not allow the operator's own network" "$(get alone)" "TypeError: fetch failed: no public address for localhost"
egress=/proc/$(processes egress | tail -1)
check "jail of egress: neither the app nor its data" "$(ls "$egress/root" | grep -vx 'lib\|lib64' | tr '\n' ' ')" "blade etc "
fresh tests/fetch
check "nothing is allowed unless it is asked for" "$(get alone)" "TypeError: Outbound fetch is disabled; start blade with --allow-fetch HOST"
kill "$server"

echo "# sockets"
fresh tests/apps/sockets
python3 tests/sockets.py "$port" --hibernate || failed=1

echo "# tcp"
crash
PORT="$port" tests/tcp/run.sh || failed=1

echo "# escape"
tests/escape.py || failed=1

echo "# engine limits and jail"
fresh tests/apps/engine --cells 2
get "" >/dev/null
check "one directory per partition" "$(find "$work/data" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort | tr '\n' ' ')" "part-0 part-1 part-2 part-3 part-4 part-5 part-6 part-7 part-8 part-9 part-a part-b part-c part-d part-e part-f "
misplaced=""
for f in $(find "$work/data" -name '*.sqlite' ! -name 'alarms.sqlite' -printf '%P\n'); do
    id=$(basename "$f" | cut -d. -f1)
    case $f in "part-${id:0:1}/"*) ;; *) misplaced="$misplaced $f";; esac
done
check "every object is in its partition's directory" "$misplaced" ""
check "errors hide their text" "$(get throw)" "Internal error"
check "an event that never settles ends" "$(get never)" "Internal error"
check "an object's event may wait for another" "$(get waiting)" '["request","alarm"]'
check "memory hog is stopped" "$(get hog)" "Internal error"
check "slow SQL is stopped" "$(get slowSql)" "Internal error"
for stuck in $(processes cell); do kill -STOP "$stuck"; done
check "stuck processes are replaced" "$(get ping; sleep 1; get ping)" $'The app was stopped and will restart\n"pong"'
head -c 5000000 /dev/urandom >"$work/bytes"
curl -s -D "$work/head" -H 'x-sent: yes' --data-binary @"$work/bytes" "localhost:$port/echo" -o "$work/back"
check "5 MB of bytes round trip" "$(cmp "$work/bytes" "$work/back" && echo same)" same
check "status and headers" "$(tr -d '\r' <"$work/head" | grep -icE '^(HTTP/1.1 202|x-got: yes|transfer-encoding: chunked|content-length)')" 3
get poison >/dev/null; sleep 2.5
check "an alarm that never returns is stopped" "$(get poisoned)" 0

cell=$(processes cell | head -1); jail="/proc/$cell"
check "jail: no network" "$(awk 'NR>2 && $1!="lo:"' "$jail/net/dev" | wc -l)" 0
check "jail: no files of the system" "$(ls "$jail/root" | grep -vx 'lib\|lib64' | tr '\n' ' ')" "app blade data "
check "jail: no capabilities" "$(awk '/CapEff/{print $2}' "$jail/status")" 0000000000000000
check "jail: a filter for system calls" "$(awk '/^Seccomp:/{print $2}' "$jail/status")" 2
check "jail: no terminal" "$(ps -o tty= -p "$cell" | tr -d ' ')" "?"
jail="/proc/$(processes front)"
check "jail: front has no network and no files" "$(awk 'NR>2 && $1!="lo:"' "$jail/net/dev" | wc -l) $(ls "$jail/root" | grep -vx 'lib\|lib64' | tr '\n' ' ')" "0 blade "
check "jail: front has a filter and no capabilities" "$(awk '/^Seccomp:|CapEff/{print $2}' "$jail/status" | tr '\n' ' ')" "0000000000000000 2 "
kill -9 "$front"; wait "$front" 2>/dev/null
for _ in $(seq 40); do kill -0 "$cell" 2>/dev/null || break; sleep 0.05; done
check "cells end with blade" "$(kill -0 "$cell" 2>&1 | grep -c 'No such process')" 1
front=""
start examples/counter
cell=$(processes cell | head -1)
kill -9 "$(processes front)"; wait "$front" 2>/dev/null; ended=$?
check "blade ends with front" "$ended $(tail -1 "$work/log") $(kill -0 "$cell" 2>&1 | grep -c 'No such process')" "1 blade: The front process ended 1"
front=""

echo "# the beta.1 layout"
fresh examples/counter
get increment >/dev/null
get alarm >/dev/null
crash
check "a crash leaves its logs behind" "$(find "$work/data" -name '*-wal' | head -1 | grep -c wal)" 1
# The beta.1 layout again, by moving the new one back.
for d in "$work/data"/part-*; do
    rm "$d/lock"
    p=${d##*-}
    for suffix in "" "-wal" "-shm"; do
        [[ -e $d/alarms.sqlite$suffix ]] && mv "$d/alarms.sqlite$suffix" "$work/data/alarms-$((16#$p)).sqlite$suffix"
    done
    for c in "$d"/*/; do
        [[ -d $c ]] || continue
        mkdir -p "$work/data/$(basename "$c")"
        mv "$c"* "$work/data/$(basename "$c")/"
        rmdir "$c"
    done
    rmdir "$d"
done
check "nothing of the new layout is left" "$(find "$work/data" -maxdepth 1 -name 'part-*' | wc -l | tr -d ' ')" 0
# What a run with a bucket leaves is no class.
mkdir "$work/data/replicas"; touch "$work/data/replicas/node"
start examples/counter
sleep 2
check "storage and a due alarm survive the move" "$(get stats)" '{"stored":1,"inMemory":0,"alarms":1}'
check "what is no object stays" "$(ls "$work/data/replicas")" node
check "the move happened" "$(find "$work/data" -maxdepth 1 -name 'alarms-*.sqlite' | wc -l | tr -d ' ')" 0

echo "# limits"
crash
python3 tests/limits.py ./bin/blade "$port" || failed=1

echo "# several nodes on one bucket"
python3 tests/fleet.py || failed=1

[[ $failed == 0 ]] && echo "all passed" || { echo "--- log"; tail -60 "$work/log"; }
exit $failed
