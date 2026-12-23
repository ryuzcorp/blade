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
get() { curl -s -m 20 "localhost:$port/$1"; }
check() { # name got want
    if [[ $2 == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1"; echo "      got:  $2"; echo "      want: $3"; failed=1; fi
}
# Checks an app whose answer is `{name: "ok" or what went wrong}`.
check_app() { # name path
    local answer; answer=$(get "$2")
    if ! jq -e 'type == "object" and length > 0' >/dev/null 2>&1 <<<"$answer"; then check "$1" "$answer" "a list of checks"; return; fi
    while IFS=$'\t' read -r name result; do check "$1: $name" "$result" ok; done < <(jq -r 'to_entries[] | [.key, .value] | @tsv' <<<"$answer")
}
server=
trap 'crash; kill $server 2>/dev/null; rm -rf "$work"' EXIT

echo "# units"
check "blood test" "$(blood test --engine vm pkg/wire pkg/egress pkg/ltx pkg/bucket pkg/fleet 2>&1 | grep -o 'passed=.*')" "passed=34 failed=0 skipped=0 refused=0"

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

get alarm >/dev/null; crash; sleep 1.2; start examples/counter --cells 2; sleep 0.5
check "alarm set before a crash fires after it" "$(get stats)" '{"stored":5,"inMemory":0,"alarms":2}'

for app in tests/apps/*/; do
    app=${app%/}
    name=$(basename "$app")
    echo "# $name"
    fresh "$app"
    check_app "$name" ""
    check_app "$name again" ""
    if grep -q after-restart "$app/worker.js"; then
        crash; start "$app"
        check_app "$name after a crash" after-restart
    fi
done

echo "# cron"
cp -r tests/cron "$work/cron"
{ cat js/system/schedule.js; echo 'export { _nextRun, _parseCron };'; } >"$work/cron/schedule.js"
fresh "$work/cron"
check_app cron ""
for _ in $(seq 70); do [[ $(get runs | jq length) -ge 2 ]] && break; sleep 1; done
check "a run that fails is made again" "$(get runs)" '[["* * * * *",0],["* * * * *",0]]'

echo "# fetch"
python3 tests/fetch/server.py 8790 &
server=$!
fresh tests/fetch --allow-fetch localhost
check_app fetch ""
fresh tests/fetch --allow-fetch '*'
check "* does not allow the operator's own network" "$(get alone)" "TypeError: fetch failed: no public address for localhost"
egress=/proc/$(processes egress | tail -1)
check "jail of egress: neither the app nor its data" "$(ls "$egress/root" | grep -vx lib64 | tr '\n' ' ')" "blade dev etc lib link proc tmp usr "
fresh tests/fetch
check "nothing is allowed unless it is asked for" "$(get alone)" "TypeError: Outbound fetch is disabled; start blade with --allow-fetch HOST"
kill "$server"

echo "# sockets"
fresh tests/apps/sockets
python3 tests/sockets.py "$port" --hibernate || failed=1

echo "# engine limits and jail"
fresh tests/apps/engine --cells 2
get "" >/dev/null
check "no object outside its class" "$(find "$work/data" -type d -printf '%P\n' | sort | xargs)" "Other Probe Slow"
check "errors hide their text" "$(get throw)" "Internal error"
check "an event that never settles ends" "$(get never)" "Internal error"
check "memory hog is stopped" "$(get hog)" "Internal error"
# By the limit of the turn or, on a slow machine, by the watchdog: nothing interrupts a statement.
check "slow SQL is stopped" "$(get slowSql | sed 's/^The app was stopped and will restart$/Internal error/')" "Internal error"
for stuck in $(processes cell); do kill -STOP "$stuck"; done
check "stuck processes are replaced" "$(get ping; get ping)" $'The app was stopped and will restart\n"pong"'
head -c 5000000 /dev/urandom >"$work/bytes"
curl -s -D "$work/head" -H 'x-sent: yes' --data-binary @"$work/bytes" "localhost:$port/echo" -o "$work/back"
check "5 MB of bytes round trip" "$(cmp "$work/bytes" "$work/back" && echo same)" same
check "status and headers" "$(tr -d '\r' <"$work/head" | grep -icE '^(HTTP/1.1 202|x-got: yes|transfer-encoding: chunked|content-length)')" 3
get poison >/dev/null; sleep 2.5
check "an alarm that never returns is stopped" "$(get poisoned)" 0

cell=$(processes cell | head -1); jail="/proc/$cell"
check "jail: no network" "$(awk 'NR>2 && $1!="lo:"' "$jail/net/dev" | wc -l)" 0
check "jail: no home, no /etc" "$(ls "$jail/root" | grep -vx lib64 | tr '\n' ' ')" "app blade data dev lib link proc tmp usr "
check "jail: no capabilities" "$(awk '/CapEff/{print $2}' "$jail/status")" 0000000000000000
check "jail: no terminal" "$(ps -o tty= -p "$cell" | tr -d ' ')" "?"
kill -9 "$front"; wait "$front" 2>/dev/null
for _ in $(seq 40); do kill -0 "$cell" 2>/dev/null || break; sleep 0.05; done
check "cells end with the front process" "$(kill -0 "$cell" 2>&1 | grep -c 'No such process')" 1
front=""

echo "# several nodes on one bucket"
python3 tests/fleet.py || failed=1

[[ $failed == 0 ]] && echo "all passed" || { echo "--- log"; tail -60 "$work/log"; }
exit $failed
