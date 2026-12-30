# What processes may do, how they are stopped, and data of beta.1.
echo "# escape"
tests/escape.py || failed=1

echo "# engine limits and jail"
fresh tests/apps/engine --cells 2
get "" >/dev/null
check "one directory per partition" "$(find "$work/data" -mindepth 1 -maxdepth 1 ! -name lock ! -name oidc -printf '%f\n' | sort | tr '\n' ' ')" "part-0 part-1 part-2 part-3 part-4 part-5 part-6 part-7 part-8 part-9 part-a part-b part-c part-d part-e part-f "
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
curl -s -D "$work/head" -H $'x-sent: a\xc3\xa9z' --data 'echo' "localhost:$port/echo" -o /dev/null
# Like workerd, field values decode as UTF-8: valid sequences round-trip byte-identical.
# (Lone octets become U+FFFD on the way in and can no longer be set as a field value,
# so no echo can carry them; that loss is pinned live by the workerd corpus case
# header-non-ascii-bytes instead.)
check "header octets round trip" "$(LC_ALL=C grep -aiFx $'x-got: a\xc3\xa9z\r' "$work/head" | wc -l)" 1
get poison >/dev/null; sleep 2.5
check "an alarm that never returns is stopped" "$(get poisoned)" 0

# Beside three others on one processor a turn takes the 2.5 seconds that it has by the clock. Each begins at another
# time between two pings. Linux shares a processor out by session, so each of the others has its own.
cells=$(processes cell) busy=()
for _ in 1 2 3; do setsid taskset -c 0 sh -c 'while :; do :; done' & busy+=($!); done
for cell in $cells; do taskset -apc 0 "$cell" >/dev/null; done
for _ in 1 2 3; do sleep 0.83; check "a long turn on a busy processor ends" "$(get spin)" "Internal error"; done
check "and nothing ends with it" "$(processes cell)" "$cells"
kill "${busy[@]}"
for cell in $(processes cell); do taskset -apc "0-$(($(nproc --all) - 1))" "$cell" >/dev/null; done

cell=$(processes cell | head -1); jail="/proc/$cell"
check "jail: no network" "$(awk 'NR>2 && $1!="lo:"' "$jail/net/dev" | wc -l)" 0
check "jail: no files of the system" "$(ls "$jail/root" | grep -vx 'lib\|lib64' | tr '\n' ' ')" "app blade data dev oidc "
check "jail: no capabilities" "$(awk '/CapEff/{print $2}' "$jail/status")" 0000000000000000
check "jail: a filter for system calls" "$(awk '/^Seccomp:/{print $2}' "$jail/status")" 2
check "jail: no terminal" "$(ps -o tty= -p "$cell" | tr -d ' ')" "?"
jail="/proc/$(processes front)"
check "jail: front has no network and no files" "$(awk 'NR>2 && $1!="lo:"' "$jail/net/dev" | wc -l) $(ls "$jail/root" | grep -vx 'lib\|lib64' | tr '\n' ' ')" "0 blade dev "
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
