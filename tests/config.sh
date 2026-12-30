#!/usr/bin/env bash
# Which config files blade reads, and what it says about one it cannot use. The rules themselves are
# in pkg/config/config_tests.blood. Usage: config.sh PORT
set -uo pipefail
cd "$(dirname "$0")/.."
port=${1:-8600}
app=$(mktemp -d)
trap 'rm -rf "$app"' EXIT
failed=0

check() { # name want [option...]: what the app answers, or why it does not start
    local got name=$1 want=$2
    shift 2
    rm -rf "$app/data"
    : >"$app/log" # the background process empties it later than the first look at it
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
echo '{ "ai": {} }' >"$app/wrangler.json"
check "AI needs a binding" 'blade: wrangler.json: "ai.binding" must be a binding name'
echo '{ "ai": { "binding": "MODEL", "endpoint": "https://example.com" } }' >"$app/wrangler.json"
check "AI endpoint belongs to the operator" 'blade: wrangler.json: "ai.endpoint" is not supported'
echo '{ "ai": { "binding": "MODEL" } }' >"$app/wrangler.json"
echo 'export default { fetch: (_, env) => new Response(typeof env.MODEL.run) };' >"$app/worker.js"
check "AI binding without a local endpoint" function
echo '{ "assets": {} }' >"$app/wrangler.json"
check "no asset directory" 'blade: wrangler.json: "assets.directory" must be a non-empty relative path inside the app'
echo '{ "assets": { "directory": "missing" } }' >"$app/wrangler.json"
check "missing asset directory" 'blade: assets.directory must name a directory in the app, without links or .blade'
ln -s . "$app/link"
echo '{ "assets": { "directory": "link/data" } }' >"$app/wrangler.json"
check "a link on the way to the assets" 'blade: assets.directory must name a directory in the app, without links or .blade'
echo '{ "assets": { "directory": "." } }' >"$app/wrangler.json"
echo 'ok' >"$app/index.html"
echo '/old / 301' >"$app/_redirects"
printf '/*\n  X-Test: ok\n' >"$app/_headers"
check "rules among the assets" ok
echo '/old javascript:alert(1)' >"$app/_redirects"
check "redirect scheme" 'blade: _redirects:1: expected a local path or HTTP(S) URL'
echo '/old /new 400' >"$app/_redirects"
check "redirect status" 'blade: _redirects:1: invalid redirect status 400'
printf '# a comment\n/broken\n' >"$app/_redirects"
check "missing destination" 'blade: _redirects:2: expected <from> <to> [status]'
rm "$app/_redirects"
printf '/ok\n  Bad Header: bad\n' >"$app/_headers"
check "bad header name" 'blade: _headers:2: invalid header name'
printf '/*\n  broken\n' >"$app/_headers"
check "bad header line" 'blade: _headers:2: expected Header: Value or ! Header'
truncate -s 262145 "$app/_headers"
check "oversized headers" 'blade: _headers: expected a regular file without links of at most 262144 bytes'
rm "$app/_headers" "$app/index.html"
ln -s worker.js "$app/.assetsignore"
check "linked ignore file" 'blade: .assetsignore: expected a regular file without links of at most 262144 bytes'
rm "$app/.assetsignore"
echo '{ "assets": { "directory": ".", "run_worker_first": true } }' >"$app/wrangler.json"
check "Worker first without main" 'blade: wrangler.json: "assets.run_worker_first" needs a main module'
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
service "a service blade cannot run" '{ "name": "other", "ai": {} }' '--service number 1: wrangler.json: "ai.binding" must be a binding name'

echo '{ "name": "app", "tail_consumers": [{ "service": "app" }] }' >"$app/wrangler.json"
check "a Worker cannot tail itself" 'blade: wrangler.json: cycle in tail_consumers'
echo '{ "name": "app", "tail_consumers": [{ "service": "other" }] }' >"$app/wrangler.json"
check "a missing tail consumer" 'blade: wrangler.json: tail consumer "other" is missing: give its directory with --service'
service "two Workers cannot tail each other" '{ "name": "other", "tail_consumers": [{ "service": "app" }] }' 'wrangler.json: cycle in tail_consumers'

echo '{ "durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room", "script_name": "other" }] } }' >"$app/wrangler.json"
check "an object of a missing service" 'blade: wrangler.json binds the service "other": give its directory with --service'
echo '{"migrations":[{"tag":"one","deleted_classes":["../bad"]}]}' >"$app/wrangler.json"
check "migration names stay in their partition" 'blade: wrangler.json: migrations[0].deleted_classes needs a class name'
echo '{"migrations":[{"tag":"one"},{"tag":"one"}]}' >"$app/wrangler.json"
check "unique migration tags" 'blade: wrangler.json: migrations[1] needs a distinct, non-empty tag'
echo '{"migrations":[{"tag":"one","deleted_classes":["Room"]}],"durable_objects":{"bindings":[{"name":"ROOM","class_name":"Room"}]}}' >"$app/wrangler.json"
check "delete and bind" 'blade: wrangler.json: the migrations remove the bound class Room'
echo '{"migrations":[{"tag":"one","transferred_classes":[{"from":"Room","from_script":"other","to":"Room"}]}]}' >"$app/wrangler.json"
echo 'export class Room {} export default {};' >"$app/worker.js"
service "a transfer gives up the export" '{"name":"other"}' 'Error: The source Worker still exports the transferred class Room'
echo '{ "durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room", "script_name": "other" }] } }' >"$app/wrangler.json"
echo '{ "name": "other", "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }] }' >"$other/wrangler.json"
echo 'export default { fetch: () => new Response("ok") };' >"$app/worker.js"
check "a class bound only by the caller" ok --service "$other"
echo 'export default {};' >"$other/worker.js"
service "a missing class in the service" '{ "name": "other" }' 'Error: The main module does not export a Durable Object class Room'
echo '{ "queues": { "consumers": [{ "queue": "jobs" }] } }' >"$app/wrangler.json"
service "two consumers of one queue" '{ "name": "other", "queues": { "consumers": [{ "queue": "jobs" }] } }' 'two consumers for the queue "jobs"'
echo 'export default { fetch: () => new Response("ok") };' >"$app/worker.js"
echo '{ "route": { "pattern": "API.example.com", "custom_domain": true } }' >"$app/wrangler.json"
service "a custom domain and the same route on a service" '{ "name": "other", "routes": ["/v1/*", "api.example.com/*"] }' 'Duplicate route "api.example.com/*"'
echo '{ "name": "other", "routes": ["https://api.example.com/*", "api.example.com/", "/v1/*"] }' >"$other/wrangler.json"
check "overlapping routes with different schemes or paths" ok --service "$other"
echo '{ "route": { "pattern": "api.example.com/v1/*", "custom_domain": true } }' >"$app/wrangler.json"
check "a custom domain cannot have a path" 'blade: wrangler.json: a custom domain cannot have a scheme or path'
echo '{ "route": { "pattern": "https://api.example.com", "custom_domain": true } }' >"$app/wrangler.json"
check "a custom domain cannot have a scheme" 'blade: wrangler.json: a custom domain cannot have a scheme or path'
echo '{ "route": "*example.com/*" }' >"$app/wrangler.json"
check "a wildcard host needs a dot" 'blade: wrangler.json: invalid route pattern "*example.com/*"'
echo '{ "name": "app" }' >"$app/wrangler.json"
mkdir "$app/third"
echo 'export default {};' >"$app/third/worker.js"
echo '{ "name": "third", "route": "*/v1/*" }' >"$app/third/wrangler.json"
check "the same route on two services" 'blade: Duplicate route "*/v1/*"' --service "$other" --service "$app/third"
echo '{ "name": "app" }' >"$app/wrangler.json"
service "a service missing its own binding" '{ "name": "other", "services": [{ "binding": "X", "service": "missing" }] }' 'service "other": wrangler.json binds the service "missing": give its directory with --service'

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

echo 'import fs from "node:child_process"; export default {};' >"$app/worker.js"
check "a node module that is not there" "blade: worker.js imports node:child_process, which is not supported"
echo 'import { inspect } from "util"; export default { fetch: () => Response.json([inspect([1])]) };' >"$app/worker.js"
check "node modules without the flag" 'blade: worker.js imports util, which needs "nodejs_compat" in compatibility_flags'
echo '{"main": "worker.js", "compatibility_flags": ["nodejs_als"]}' >"$app/wrangler.json"
check "nodejs_als is not for all of them" 'blade: worker.js imports util, which needs "nodejs_compat" in compatibility_flags'
echo '{"main": "worker.js", "compatibility_flags": ["nodejs_compat"]}' >"$app/wrangler.json"
check "and with it" '["[ 1 ]"]'
echo 'import process from "node:process"; import { env } from "cloudflare:workers"; export default { fetch: (_, bindings) => Response.json([process.env.WORD, typeof env, bindings.WORD]) };' >"$app/worker.js"
echo '{"main":"worker.js","compatibility_date":"2024-01-01","compatibility_flags":["nodejs_compat","nodejs_compat_populate_process_env"],"vars":{"WORD":"here"}}' >"$app/wrangler.json"
check "process env enabled before its date" '["here","object","here"]'
echo '{"main":"worker.js","compatibility_date":"2026-11-24","compatibility_flags":["nodejs_compat_do_not_populate_process_env"],"vars":{"WORD":"here"}}' >"$app/wrangler.json"
check "process env disabled after its date" '[null,"object","here"]'
echo '{"main":"worker.js","compatibility_date":"2026-11-24","compatibility_flags":["disallow_importable_env"],"vars":{"WORD":"here"}}' >"$app/wrangler.json"
check "imported env disabled without losing fetch bindings" '["here","undefined","here"]'
echo '{"main":"worker.js","compatibility_flags":["global_navigator","no_global_navigator"]}' >"$app/wrangler.json"
check "conflicting flags refuse startup" 'blade: wrangler.json: compatibility flags "global_navigator" and "no_global_navigator" cannot be used together'
echo '{"main":"worker.js","compatibility_flags":["nodejs_compat"]}' >"$app/wrangler.json"
echo 'import { z } from "zod"; export default {};' >"$app/worker.js"
check "a package without esbuild" "blade: worker.js imports zod: for packages, install esbuild in the app (npm i -D esbuild)"
cat >"$app/wrangler.json" <<'EOF'
{
  "main":"index.ts", "no_bundle":true, "vars":{"SECRET":"UNSELECTED_SECRET"}, "services":[{"binding":"S","service":"missing"}],
  "env":{"prod":{"vars":{"WORD":"here"},"define":{"MODE":"\"production build\"","process.env.DEBUG":"false","SIZE":"42"}}}
}
EOF
cat >"$app/index.ts" <<'EOF'
import { size } from "./size.js";
export default {
  fetch(_, env) {
    // MODE in comments, object keys and literals must stay intact.
    const fixed: string = "MODE";
    const object = { MODE: "property" };
    const BIGSIZE = 10;
    const shadow = (SIZE) => SIZE + 1;
    return Response.json([env.WORD, env.SECRET ?? null, MODE, process.env.DEBUG, size, fixed, object.MODE,
      /MODE/.test("MODE"), `MODE ${SIZE}`, BIGSIZE, { SIZE }, shadow(2)]);
  }
};
EOF
echo 'export const size = SIZE /* SIZE */ + 1;' >"$app/size.js"
want='["here",null,"production build",false,43,"MODE","property",true,"MODE 42",10,{"SIZE":42},3]'
check "selected bindings and unbundled defines" "$want" --env prod
check "unknown environment" 'blade: wrangler.json: no environment named "staging"' --env staging
if [[ -d tests/npm/node_modules ]]; then
    esbuild=$(realpath "$(realpath tests/npm/node_modules/esbuild)"/../@esbuild/linux-*/bin/esbuild)
    sed -i 's/"no_bundle":true/"no_bundle":false/' "$app/wrangler.json"
    # esbuild can read JSON imports. The raw file would expose the default secret to the bundle.
    echo 'import config from "./wrangler.json"; globalThis.buildConfig = config;' >>"$app/index.ts"
    BLADE_ESBUILD=$esbuild check "selected bindings and bundled defines" "$want" --env prod
    if [[ ! -f $app/data/.bundle/worker.js ]] || grep -qE 'SECRET|define' "$app/data/.bundle/wrangler.json" || grep -q 'UNSELECTED_SECRET' "$app/data/.bundle/worker.js"; then
        echo "FAIL  config: bundled config retained unused settings or no bundle was made"
        failed=1
    fi
    # Packages are in a store outside the project, as Nub has them. What is no package stays out of sight.
    store=$(mktemp -d)
    mkdir -p "$app/node_modules/@scope" "$store"/{greet@1/node_modules/greet,word@1/node_modules/@scope/word,private}
    echo 'export { default } from "@scope/word";' >"$store/greet@1/node_modules/greet/index.js"
    echo 'export default "linked";' | tee "$store/word@1/node_modules/@scope/word/index.js" >"$store/private/index.js"
    mkdir "$store/greet@1/node_modules/@scope"
    ln -s ../../../word@1/node_modules/@scope/word "$store/greet@1/node_modules/@scope/word"
    ln -s "$store/greet@1/node_modules/greet" "$app/node_modules/greet"
    ln -s "$store/private" "$app/node_modules/private"
    echo '{"main":"worker.js"}' >"$app/wrangler.json"
    echo 'import word from "greet"; export default { fetch: () => Response.json(word) };' >"$app/worker.js"
    BLADE_ESBUILD=$esbuild check "packages in a store" '"linked"'
    echo 'import word from "private"; export default { fetch: () => Response.json(word) };' >"$app/worker.js"
    BLADE_ESBUILD=$esbuild check "a link that leads to no package" 'blade: esbuild cannot bundle the app'
    rm -rf "$store" "$app/node_modules"
fi
echo '{"define":{"bad-key":"1"}}' >"$app/wrangler.json"
check "invalid define" 'blade: wrangler.json: invalid define key "bad-key"'
echo '{"limits":{"cpu_ms":9}}' >"$app/wrangler.json"
check "invalid CPU limit" 'blade: wrangler.json: "limits.cpu_ms" must be an integer from 10 to 300000'
echo '{"limits":{"subrequests":"5"}}' >"$app/wrangler.json"
check "invalid subrequest limit" 'blade: wrangler.json: "limits.subrequests" must be an integer from 1 to 10000000'
echo '{"env":{"prod":{"limits":{"memory":20}}}}' >"$app/wrangler.json"
check "unknown limit in an environment" 'blade: wrangler.json: "limits.memory" is not supported' --env prod
cat >"$app/worker.js" <<'EOF'
export default {
  async fetch() {
    let calls = 0;
    try {
      while (calls < 1002) { await fetch("data:,ok"); calls++; }
    } catch (e) { return new Response(calls + ":" + e.message); }
    return new Response(String(calls));
  }
};
EOF
echo '{"limits":{"subrequests":10000000}}' >"$app/wrangler.json"
check "a Worker cannot raise its own ceiling" '1000:Too many subrequests.' --max-subrequests 1000
check "and has more by default" '1002'
echo '{"main":"worker.js","vars":{"WORD":"config"},"env":{"prod":{},"test":{}}}' >"$app/wrangler.json"
echo 'export default { fetch: (_, env) => Response.json([env.WORD, env.EXTRA, env.MULTI, env.EMPTY]) };' >"$app/worker.js"
cat >"$app/.dev.vars" <<'DOTENV'
export WORD="one # two" # outside
EXTRA=first
EXTRA = second # last wins
MULTI="a\nb"
EMPTY=
DOTENV
cat >"$app/.dev.vars.prod" <<'DOTENV'
WORD: 'prod#only'
MULTI=`one
two`
DOTENV
check "dotenv quotes, export, comments and last definition" '["one # two","second","a\nb",""]'
check "a named file replaces the base file" '["prod#only",null,"one\ntwo",null]' --env prod
check "a missing named file falls back to the base file" '["one # two","second","a\nb",""]' --env test
if [[ -n ${esbuild:-} ]]; then
    BLADE_ESBUILD=$esbuild check "dotenv bindings after bundling" '["prod#only",null,"one\ntwo",null]' --env prod
    if grep -rqF 'prod#only' "$app/data/.bundle"; then echo "FAIL  bundled a development secret"; failed=1; fi
fi
exit $failed
