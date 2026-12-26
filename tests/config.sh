#!/usr/bin/env bash
# Which config files blade reads, and what it says about one it cannot use. The rules themselves are
# in pkg/config/config_tests.blood. Usage: config.sh PORT
set -uo pipefail
cd "$(dirname "$0")/.."
port=$1
app=$(mktemp -d)
trap 'rm -rf "$app"' EXIT
failed=0

check() { # name want [option...]: what the app answers, or why it does not start
    local got name=$1 want=$2
    shift 2
    rm -rf "$app/data"
    ./bin/blade serve "$app" --port "$port" --data "$app/data" --cells 1 "$@" 2>"$app/log" &
    for _ in $(seq 200); do
        got=$(curl -s -m 20 "localhost:$port/") && break
        got=$(grep -a '^blade: ' "$app/log") && break
        sleep 0.05
    done
    kill -9 $! 2>/dev/null
    wait $! 2>/dev/null
    if [[ $got == "$want" ]]; then echo "ok    config: $name"; else echo "FAIL  config: $name"; echo "      got:  $got"; echo "      want: $want"; failed=1; fi
}

echo 'export default { fetch: async (_, env) => new Response(env.WORD) };' >"$app/worker.js"
echo '{ "main": "worker.js", /* no more */ "vars": { "WORD": "hi // there", }, }' >"$app/wrangler.jsonc"
check "comments and last commas" "hi // there"
echo '{ "vars": { "WORD": "json" } }' >"$app/wrangler.json"
check "wrangler.json comes first" "json"
echo '{ "assets": {} }' >"$app/wrangler.json"
check "an unknown key" 'blade: wrangler.json: "assets" is not supported'
echo '{ "services": [{ "binding": "S", "service": "missing" }] }' >"$app/wrangler.json"
check "a missing service" 'blade: wrangler.json binds the service "missing": give its directory with --service'

echo '{ "services": [{ "binding": "S", "service": "other", "props": [] }] }' >"$app/wrangler.json"
check "service props must be an object" 'blade: wrangler.json: "services[0].props" must be an object'
echo '{ "durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room", "script_name": "" }] } }' >"$app/wrangler.json"
check "an empty script_name" 'blade: wrangler.json: "durable_objects.bindings[0].script_name" must be a non-empty string'

other=$app/other
mkdir "$other"
echo 'export class Room {} export default { fetch() {} };' >"$other/worker.js"
objects='"durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room" }] }'
echo "{ \"name\": \"app\", $objects }" >"$app/wrangler.json"
service() { # name config want
    echo "$2" >"$other/wrangler.json"
    check "$1" "blade: $3" --service "$other"
}
service "a service without a name" '{}' '--service number 1 needs a "name" in its wrangler.json'
service "a service with the app's name" '{ "name": "app" }' 'two Workers have the name "app"'
service "a class in two Workers" "{ \"name\": \"other\", $objects }" 'two Workers have the Durable Object class "Room"'
service "a service blade cannot run" '{ "name": "other", "assets": {} }' '--service number 1: wrangler.json: "assets" is not supported'

echo '{ "durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room", "script_name": "other" }] } }' >"$app/wrangler.json"
check "an object of a missing service" 'blade: wrangler.json binds the service "other": give its directory with --service'
echo '{ "name": "other", "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }] }' >"$other/wrangler.json"
echo 'export default { fetch: () => new Response("ok") };' >"$app/worker.js"
check "a class bound only by the caller" ok --service "$other"
echo 'export default {};' >"$other/worker.js"
service "a missing class in the service" '{ "name": "other" }' 'Error: The main module does not export a Durable Object class Room'
echo '{ "queues": { "consumers": [{ "queue": "jobs" }] } }' >"$app/wrangler.json"
service "two consumers of one queue" '{ "name": "other", "queues": { "consumers": [{ "queue": "jobs" }] } }' 'two consumers for the queue "jobs"'

cat >"$app/wrangler.json" <<'EOF'
{ "kv_namespaces": [{ "binding": "KV" }], "d1_databases": [{ "binding": "DB", "database_name": "app" }], "r2_buckets": [{ "binding": "R2" }] }
EOF
cat >"$app/worker.js" <<'EOF'
export default {
  async fetch(_, { KV, DB, R2 }) {
    await KV.put("k", "kv");
    await R2.put("k", "r2");
    return Response.json([await KV.get("k"), await DB.prepare("SELECT 'd1' AS x").first("x"), await (await R2.get("k")).text()]);
  },
};
EOF
check "bindings without ids" '["kv","d1","r2"]'

echo 'import fs from "node:fs"; export default {};' >"$app/worker.js"
check "a node module that is not there" "blade: worker.js imports node:fs, which is not supported"
echo 'import { inspect } from "util"; export default { fetch: () => Response.json([inspect([1])]) };' >"$app/worker.js"
check "node modules without the flag" 'blade: worker.js imports util, which needs "nodejs_compat" in compatibility_flags'
echo '{"main": "worker.js", "compatibility_flags": ["nodejs_als"]}' >"$app/wrangler.json"
check "nodejs_als is not for all of them" 'blade: worker.js imports util, which needs "nodejs_compat" in compatibility_flags'
echo '{"main": "worker.js", "compatibility_flags": ["nodejs_compat"]}' >"$app/wrangler.json"
check "and with it" '["[ 1 ]"]'
echo 'import { z } from "zod"; export default {};' >"$app/worker.js"
check "a package without esbuild" "blade: worker.js imports zod: for packages, install esbuild in the app (npm i -D esbuild)"
exit $failed
