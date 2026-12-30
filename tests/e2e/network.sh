# SQL against SQLite, WebSockets and TCP.
echo "# sql"
crash
tests/sql/run.py "$port" 1 10 || failed=1

echo "# sockets"
fresh tests/apps/sockets
python3 tests/sockets.py "$port" --hibernate || failed=1

echo "# tcp"
crash
PORT="$port" tests/tcp/run.sh || failed=1

echo "# inbound TLS"
PORT="$port" tests/tls/run.sh || failed=1

echo "# binding sockets"
fresh tests/apps/network
check_app "binding sockets" ""

echo "# EventSource"
mkfifo "$work/sse-port"
python3 tests/apps/network/events.py >"$work/sse-port" 2>"$work/sse-log" &
server=$!
read -r sse_port <"$work/sse-port"
check_app "EventSource" "sse-denied?port=$sse_port"
fresh tests/apps/network --allow-fetch 127.0.0.1
check_app "EventSource" "sse?port=$sse_port"
check "EventSource can supply a response stream" "$(get "sse-forward?port=$sse_port")" none
check "EventSource can supply waitUntil" "$(get "sse-background?port=$sse_port")" waiting
# One request ended normally at EOF. The peer must see cancellation of the
# explicit close, abandoned connection, response stream and background task.
for _ in $(seq 100); do
    stats=$(curl -fsS --max-time 2 "http://127.0.0.1:$sse_port/stats")
    [[ $stats == 5/4 ]] && break
    sleep 0.05
done
check "EventSource releases all streams" "$stats" 5/4
kill "$server"
server=

echo "# IPv6"
if ipv6_available; then
    fresh tests/tls/app --host ::1
    url="http://[::1]:$port"
    check "IPv6 HTTP/1.1 Host" "$(curl --noproxy '*' -fsS --http1.1 --max-time 10 "$url/probe")" "$url/probe"
    timeout -k 2 15 node tests/ipv6.mjs --inbound "$url" || failed=1
    . tests/tcp/cert.sh
    mkfifo "$work/ports"
    node tests/ipv6.mjs "$work/srv.pem" "$work/srv.key" >"$work/ports" &
    server=$!
    ports=$(head -1 "$work/ports")
    if ! jq -e '.http and .https and .tcp and .http4 and .tcp4' <<<"$ports" >/dev/null || [[ -z $ports ]]; then
        echo "FAIL  IPv6 servers did not start"
        failed=1
    else
        query=$(jq -rn --arg ports "$ports" '$ports | @uri')
        tcp=$(jq -r .tcp <<<"$ports")
        fresh tests/apps/network --allow-fetch '*' --allow-connect '*:*'
        check_app "public-only IPv6" "denied?ports=$query"
        http=$(jq -r .http <<<"$ports")
        SSL_CERT_FILE="$work/ca.pem" fresh tests/apps/network --allow-fetch '*' --allow-fetch "[::1]:$http"
        check_app "IPv6 port rules" "restricted?ports=$query"
        SSL_CERT_FILE="$work/ca.pem" fresh tests/apps/network --allow-fetch '[::1]' --allow-fetch localhost \
            --allow-connect "[::1]:$tcp" --allow-connect "localhost:$tcp"
        check_app "IPv6" "allowed?ports=$query"
    fi
    kill "$server"
fi

echo "# Workers AI"
ai_port=$((port + 1))
ai_base="http://127.0.0.1:$ai_port"
python3 tests/ai/server.py "$ai_port" >"$work/ai-log" 2>&1 &
server=$!
ai_start() {
    BLADE_AI_TOKEN=test-ai-secret fresh tests/ai/main --cells 1 --service tests/ai/unbound --ai-endpoint "$ai_base/$1"
}
ai_start client/v4/accounts/example/ai/run
check "AI token absent from Worker" "$(get secret)" '[null,null,null]'
for role in cell front; do
    check "AI token absent from $role jail" "$(grep -ac test-ai-secret "/proc/$(processes "$role")/environ")" 0
done
check "AI is absent in unbound Worker" "$(get forge)" undefined
check "AI REST result and IDs" "$(get json)" '[{"response":"ok"},"req","log",200]'
check "AI binary response" "$(get image)" '[true,0,1,2,250]'
check "AI streams events before EOF" "$(get stream)" $'data: hello\n\ndata: done'
check "AI rejects traversal" "$(get escape)" "fetch failed: the request is malformed"
check "AI refuses redirects" "$(get redirect)" 'Received a redirect response with redirect mode set to "error".'
check "AI does not enable fetch" "$(get fetch)" "Outbound fetch is disabled; start blade with --allow-fetch HOST"
ai_start v1/chat/completions
check "AI OpenAI-compatible endpoint" "$(get openai)" '{"choices":[{"message":{"content":"hello"}}]}'
check "no forged requests or redirected credentials" "$(grep -Ec 'forged|admin|leaked' "$work/ai-log")" 0

. tests/hyperdrive/run.sh
