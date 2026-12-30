echo "# RPC promise pipelining"
fresh tests/apps/rpc --max-subrequests 1
check "two separate calls exceed the budget" "$(get two-calls)" '"Too many subrequests."'
check "one request for an object chain" "$(get object-chain)" 15
check "one request for an entrypoint chain" "$(get service-chain)" 3
check "same-object target stays local" "$(get local-target)" true
check "one request for a property argument" "$(get local-property)" '"answer=7"'
check "one request for a call argument" "$(get local-call)" '"answer=4"'

fresh tests/apps/rpc --max-subrequests 2
check "one request to open a session and one for the entire capability chain" "$(get cap-chain)" 7

fresh tests/services/main --service tests/services/auth --cells 2 --max-subrequests 1
check "one request for a separate Worker and its returned target" "$(get pipeline)" '"admin"'
check "one request for two calls on the same service" "$(get sibling)" '"valid:alice:s3cr3t"'

echo "# public Worker routes"
for name in main api auth; do
    mkdir -p "$work/$name/public/api"
    echo "$name file" >"$work/$name/public/api/page.txt"
    echo "$name root" >"$work/$name/public/root.txt"
    cp tests/services/routed.js "$work/$name/worker.js"
done
cat >"$work/main/wrangler.json" <<'JSON'
{
  "route": "api.example.com/private/*", "main": "worker.js", "assets": {"directory": "public"},
  "env": {"prod": {"vars": {"NAME": "main"}, "services": [{"binding": "AUTH", "service": "auth"}]}}
}
JSON
cat >"$work/api/wrangler.json" <<'JSON'
{
  "name": "api", "main": "worker.js", "assets": {"directory": "public"}, "route": "/old/*",
  "env": {"prod": {"vars": {"NAME": "api"},
    "hyperdrive": [{"binding": "POOL", "id": "routed-db", "localConnectionString": "postgres://test@127.0.0.1/sample"}],
    "federated_credentials": [
    {"binding": "GCP", "provider": "gcp", "workload_identity_provider": "projects/123/locations/global/workloadIdentityPools/stub/providers/stub"}
  ], "routes": [
    "api.example.com/*", "/api/*", {"pattern": "shop.test", "custom_domain": true}
  ]}}
}
JSON
cat >"$work/auth/wrangler.json" <<'JSON'
{
  "name": "auth", "vars": {"NAME": "auth"}, "main": "worker.js", "assets": {"directory": "public"},
  "routes": [{"pattern": "*.example.com/*", "zone_name": "example.com"}, "/api/auth/*", "/auth/*"]
}
JSON
BLADE_DATA_TOKEN=route-data-token fresh "$work/main" --service "$work/auth" --service "$work/api" --cells 2 --env prod
check "inherited service environment starts federated egress" "$(processes egress | wc -l)" 1
route_get() { curl -fsS --max-time 10 -H "Host: $1" "http://127.0.0.1:$port/$2"; }
check "main fallback" "$(route_get example.com old/users)" main
check "main route" "$(route_get api.example.com private/users)" main
check "exact host with port" "$(route_get API.EXAMPLE.COM:8080 users)" api
check "wildcard subdomain" "$(route_get x.example.com users)" auth
check "custom domain" "$(route_get shop.test users)" api
check "longer path" "$(get api/auth/user)" auth
check "service path with query" "$(get 'api/user?x')" api
check "main file" "$(route_get example.com root.txt)" "main root"
check "service file" "$(get api/page.txt)" "api file"
check "same path on another service" "$(route_get x.example.com api/page.txt)" "auth file"
check "binding bypasses public routes and carries cf" "$(get internal)" '["auth",42]'
PYTHONPATH=tests python3 - "$port" <<'PY' || failed=1
import sys
from websocket import Socket

for path, owner in [("/ws", "main"), ("/api/page.txt", "api"), ("/auth/ws", "auth")]:
    ws = Socket(int(sys.argv[1]), path)
    assert ws.status == 101 and ws.echo(b"hello") == (1, (owner + ":hello").encode()), path
    ws.s.close()
print("ok    WebSocket upgrades run in the selected Worker")
PY

# Reserved operator paths keep their authentication ahead of public Worker routes.
operator_url="http://127.0.0.1:$port/_blade/admin/v1/cells"
check "operator route needs its token before public dispatch" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -X POST "$operator_url")" 401
check "operator route refuses duplicate bearer headers" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -H 'Authorization: Bearer route-data-token' -H 'Authorization: Bearer route-data-token' -X POST "$operator_url")" 401
check "operator route still requires POST" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -H 'Authorization: Bearer route-data-token' "$operator_url")" 405
check "authenticated operator listing needs a bucket" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -H 'Authorization: Bearer route-data-token' -X POST "$operator_url")" 503
check "OIDC discovery keeps its reserved path before public dispatch" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' "http://127.0.0.1:$port/_blade/oidc/accounts/other/.well-known/openid-configuration")" 404
check "ordinary well-known paths follow public routes" "$(route_get api.example.com .well-known/openid-configuration)" api
check "Artifacts host API keeps its authentication before public dispatch" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' "http://127.0.0.1:$port/_blade/artifacts/v1/namespaces/test/repos")" 401
check "Artifacts git keeps its method check before public dispatch" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -X DELETE "http://127.0.0.1:$port/git/test/repo.git/info/refs")" 405
check "ordinary git paths follow public routes" "$(route_get api.example.com git/test/repo.git/page)" api
check "unknown operator paths follow public routes" "$(route_get api.example.com _blade/admin/v1/unknown)" api
fresh "$work/main" --service "$work/auth" --service "$work/api" --cells 2 --env prod
check "operator route is unavailable without its token" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -X POST "$operator_url")" 404
check "public routes remain available without an operator token" "$(route_get api.example.com users)" api

python3 tests/fleet/s3.py "$((port + 2))" >>"$work/log" 2>&1 & server=$!
for _ in $(seq 100); do curl -fs "http://127.0.0.1:$((port + 2))/_control" >/dev/null && break; sleep 0.05; done
check "deploy identity uses the inherited service environment" "$(AWS_ACCESS_KEY_ID=key AWS_SECRET_ACCESS_KEY=secret ./bin/blade deploy "$work/main" --service "$work/auth" --service "$work/api" --env prod --bucket s3://test/routed --endpoint "http://127.0.0.1:$((port + 2))" --json 2>>"$work/log" | jq -c .uses)" '["federated-credentials-v1"]'
