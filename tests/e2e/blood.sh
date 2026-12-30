# Workers in Blood: `examples/blood` with every binding, served by `blade serve`, and as `blade build` leaves it.
if [[ -z $(command -v blood) || -z $(command -v wasm-ld) ]]; then
    echo "skipped: no blood or wasm-ld on PATH"
    return
fi

# On its own, as the app of anyone else is.
app=$work/app
cp -r examples/blood "$app"
cp -r pkg/worker "$app/worker"
sed -i 's|name: "worker",|& source: .Path { path: "worker" },|' "$app/package.blood"
echo "Workspace { members: [\".\", \"worker\"], $(grep -o 'toolchain: "[^"]*"' workspace.blood) }" >"$app/workspace.blood"
(cd "$app" && blood pkg lock) >>"$work/log" 2>&1

post() { curl -s -m 60 --data-binary "$2" "localhost:$port/$1"; }
put() { curl -s -m 60 -X PUT --data-binary "$2" "localhost:$port/$1"; }
status() { curl -s -m 60 -o /dev/null -w "%{http_code}" "localhost:$port/$1"; }
logged() { # text
    for _ in $(seq 100); do grep -qF "$1" "$work/log" && return; sleep 0.05; done
    return 1
}
expect_log() { if logged "$2"; then echo "ok    $1"; else check "$1" "$(tail -3 "$work/log")" "$2"; fi; }

ask() { # what serves it
    check "$1: a variable" "$(get "")" "Hello, World!"
    check "$1: a parameter" "$(get users/7) $(status users/x) $(status nowhere)" "user 7 400 404"
    check "$1: a body" "$(post echo héllo)" "héllo"
    check "$1: a body read in pieces" "$(head -c 20000000 /dev/zero | curl -s --data-binary @- "localhost:$port/upload")" "20000000 bytes"
    check "$1: a body that is too large" "$(head -c 60000000 /dev/zero | curl -s -o /dev/null -w "%{http_code}" --data-binary @- "localhost:$port/upload")" 413
    check "$1: server-sent events" "$(get ticks | tr -d '\n')" "data: tick 0data: tick 1data: tick 2"

    check "$1: KV" "$(put kv/a one) $(get kv/a) $(get kv) $(status kv/none)" "stored one a 3 404"
    check "$1: KV forgets" "$(curl -s -X DELETE "localhost:$port/kv/a")$(status kv/a)" 404
    check "$1: R2" "$(put files/a.txt "a file")$(get files/a.txt) $(get files) $(status files/none)" "a file a.txt 6 404"
    check "$1: R2 keeps the content type" "$(curl -s -o /dev/null -w "%{content_type}" "localhost:$port/files/a.txt")" "text/plain"
    check "$1: D1" "$(post notes "it's") $(post notes two) $(get notes)" 'note 1 note 2 [{"id":1,"text":"it'"'"'s"},{"id":2,"text":"two"}]'
    check "$1: a rate limit" "$(for _ in 1 2 3 4 5 6; do get limited; echo; done | sort | uniq -c | tr -s ' \n' ' ')" " 1 too often 5 welcome "
    check "$1: analytics" "$(post visit "")" ""
    post jobs task
    expect_log "$1: a queue takes text" "jobs: task"
    expect_log "$1: a queue takes structs" "jobs: a note"

    check "$1: an object keeps its memory" "$(get rooms/a/seen) $(get rooms/a/seen) $(get rooms/b/seen)" "1 2 1"
    check "$1: an object's storage" "$(get rooms/a/stored) $(get rooms/a/stored)" "1 2"
    check "$1: an object's SQL" "$(post rooms/a/log x) $(post rooms/a/log y)" "x x,y"
    check "$1: an error of the host" "$(status rooms/a/broken)" 500
    expect_log "$1: an error of the host is logged" "no such column: nonsense at offset 7: SQLITE_ERROR"
    post rooms/a/wake ""
    expect_log "$1: an alarm" "alarm of a room that saw 2"
    check "$1: WebSockets" "$(node -e '
        const open = () => new Promise((done) => { const s = new WebSocket("ws://localhost:'"$port"'/rooms/chat/live"); s.onopen = () => done(s); });
        const next = (s) => new Promise((done) => { s.onmessage = (e) => done(e.data); s.onclose = (e) => done(e.reason); });
        const [a, b] = [await open(), await open()];
        const heard = Promise.all([next(a), next(b)]);
        a.send("hi");
        console.log(...await heard);
        b.send(new Uint8Array(1));
        console.log(await next(b));
        a.close();' --input-type=module | tr '\n' ' ')" "1: hi 1: hi text only "

    check "$1: many at once" "$(for i in $(seq 20); do get "users/$i" & get ticks >/dev/null & done | grep -o "user" | wc -l)" 20
    check "$1: a trap" "$(status trap) $(get users/8)" "500 user 8"
    expect_log "$1: a trap is logged with Blood's names" "app.routes"
}

fresh "$app"
check "blade serve applies the app's migrations" "$(jq -c .tags "$work/data/migrations.json")" '["v1"]'
ask "blade serve"
stop
start "$app"
check "a room is as it was after a restart" "$(get rooms/a/seen) $(get rooms/a/stored)" "3 3"

./bin/blade build "$app" --out "$work/built" 2>/dev/null
check "blade build writes an app" "$(ls "$work/built" | tr '\n' ' ')" "app.wasm blood.js worker.js wrangler.json "
check "blade build keeps the migrations" "$(jq -cS .migrations "$work/built/wrangler.json")" "$(jq -cS .migrations "$app/wrangler.json")"
fresh "$work/built"
ask "blade build"

python3 tests/fleet/s3.py "$((port + 10))" >>"$work/log" 2>&1 & server=$!
while ! curl -s -o /dev/null "localhost:$((port + 10))/_control"; do sleep 0.05; done
check "blade deploy" "$(AWS_ACCESS_KEY_ID=key AWS_SECRET_ACCESS_KEY=secret ./bin/blade deploy "$app" --bucket s3://test/blood --endpoint "http://127.0.0.1:$((port + 10))" 2>&1 | grep -o "app.wasm\|blood.js\|worker.js\|main.blood" | sort -u | tr '\n' ' ')" "app.wasm blood.js worker.js "
check "blade deploy applies the app's migrations" "$(curl -fsS "localhost:$((port + 10))/test/blood/migrations.json" | jq -c .tags)" '["v1"]'
check "blade deploy --json prints no OIDC identity for an app without OIDC bindings" "$(AWS_ACCESS_KEY_ID=key AWS_SECRET_ACCESS_KEY=secret ./bin/blade deploy "$app" --bucket s3://test/blood --endpoint "http://127.0.0.1:$((port + 10))" --json 2>/dev/null | jq -c '{uses, identity}')" '{"uses":[],"identity":null}'

jq '.routes = ["blood.example.com/*", "/users/*"]' "$app/wrangler.json" >"$work/routes.json"
mv "$work/routes.json" "$app/wrangler.json"
fresh tests/fleet --service "$app"
check "a Blood service by host" "$(curl -fsS -H 'Host: blood.example.com' "localhost:$port/")" "Hello, World!"
check "a Blood service by path and the main Worker by default" "$(get users/7) $(get up)" "user 7 up"
check "a routed Blood service applies its migrations" "$(jq -c .tags "$work/data/migrations.json")" '["v1"]'

check "blade build wants Blood" "$(./bin/blade build tests/apps/context --out "$work/no" 2>&1)" 'blade: blade build is for Workers in Blood, and "main" is no .blood file'
check "a missing compiler" "$(BLADE_BLOOD=/none ./bin/blade build "$app" --out "$work/no" 2>&1 | grep -o "needs the compiler")" "needs the compiler"
# The last ones, as they break the app.
echo "this is not Blood" >>"$app/src/main.blood"
check "what the compiler says" "$(./bin/blade build "$app" --out "$work/no" 2>&1 | grep -c "main.blood" | sed 's/[1-9].*/some/')" some
echo 'Package { name: "app" }' >"$app/package.blood"
check "a package without a readable name" "$(./bin/blade build "$app" --out "$work/no" 2>&1 | grep -o "no line with the package's name")" "no line with the package's name"
