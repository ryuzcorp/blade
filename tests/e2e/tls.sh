echo "# inbound TLS"
PORT="$port" tests/tls/run.sh || failed=1

# Outbound mTLS and the environment-scoped bindings.
echo "# client TLS and bindings"
. tests/tcp/cert.sh
sed 's/serverAuth/clientAuth/' "$work/ext.cnf" >"$work/client.cnf"
openssl req -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes \
    -keyout "$work/client.key" -out "$work/client.csr" -subj "/CN=blade-client" 2>/dev/null
openssl x509 -req -in "$work/client.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial \
    -out "$work/client.pem" -days 2 -extfile "$work/client.cnf" 2>/dev/null
cat "$work/ca.pem" >>"$work/client.pem"
openssl req -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes \
    -keyout "$work/second.key" -out "$work/second.csr" -subj "/CN=second-client" 2>/dev/null
openssl x509 -req -in "$work/second.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial \
    -out "$work/second.pem" -days 2 -extfile "$work/client.cnf" 2>/dev/null
cat "$work/ca.pem" >>"$work/second.pem"
app=tests/bindings/app
service=tests/bindings/inbox
refuse_client() {
    local why=$1 cert=$2 key=$3
    if timeout 8 ./bin/blade serve "$app" --service "$service" --port 0 --data "$work/data" --mtls-cert "client=$cert,$key" >"$work/error" 2>&1 ||
        ! grep -q -- '--mtls-cert' "$work/error"; then
        echo "FAIL  mTLS accepted $why"; cat "$work/error"; failed=1
    else echo "ok    mTLS refused $why"; fi
}
ln -s "$work/client.key" "$work/symlink"
refuse_client symlink "$work/client.pem" "$work/symlink"
ln "$work/client.pem" "$work/alias"
refuse_client hardlink "$work/client.pem" "$work/client.key"
rm "$work/alias"
refuse_client mismatch "$work/client.pem" "$work/srv.key"
refuse_client server-EKU "$work/srv.pem" "$work/srv.key"
cp "$work/client.key" "$work/data/key"
refuse_client data-directory "$work/client.pem" "$work/data/key"
truncate -s 65537 "$work/oversize"
refuse_client oversize "$work/oversize" "$work/client.key"

peer=$((port + 1))
node tests/bindings/server.mjs "$work" "$peer" &
server=$!
for _ in $(seq 100); do [[ -e "$work/ready" ]] && break; sleep 0.05; done
SSL_CERT_FILE="$work/ca.pem" fresh "$app" --service "$service" --cells 3 --allow-fetch 127.0.0.1 \
    --mtls-cert "client=$work/client.pem,$work/client.key" --mtls-cert "second=$work/second.pem,$work/second.key"
shared=$((peer + 3))
for round in 1 2; do
    check "HTTPS keep-alive round $round" "$(get "plain?port=$shared")" "TLSv1.3:none:1"
    check "first client round $round" "$(get "CERT?port=$shared")" "TLSv1.3:blade-client:2"
    check "second client round $round" "$(get "SECOND?port=$shared")" "TLSv1.3:second-client:3"
done
check "idle TLS peer closes" "$(get "CERT?port=$shared&bye")" "TLSv1.3:blade-client:2"
check "new handshake keeps the identity" "$(get "CERT?port=$shared")" "TLSv1.3:blade-client:4"
check "client authentication" "$(get "CERT?port=$peer")" "TLSv1.3:blade-client"
check "incompatible client signature scheme" "$(get "CERT?port=$((peer + 2))")" "TLSv1.3:none"
for route in plain denied MISSING; do
    result=$(get "$route?port=$peer")
    check "mTLS blocked $route" "${result%% *}" error
done
for role in cell front egress; do
    for pid in $(processes "$role"); do
        if grep -aFq "$work/client.key" "/proc/$pid/cmdline" || [[ -e /proc/$pid/root$work/client.key ]]; then
            echo "FAIL  client key visible in $role"; failed=1
        fi
    done
done
check "local email" "$(get local)" "in@example.org:body"
check "service reply" "$(get reply)" "out@example.org:answer"
for route in background background-error; do
    expected=sent
    if [[ $route == background-error ]]; then expected="error handler failed"; fi
    check "email handler $route" "$(get "$route")" "$expected"
    for _ in $(seq 100); do
        received=$(get received)
        [[ $received == "out@example.org:$route" ]] && break
        sleep 0.05
    done
    check "waitUntil reply after $route" "$received" "out@example.org:$route"
done
check "forward headers" "$(get forward)" "yes"
check "oversized forward leaves email unclaimed" "$(get oversize)" "error Email rejected: Email exceeds 8 MiB"
check "email rejection" "$(get reject)" "error Email rejected: blocked"
for route in sender recipient; do check "email policy $route" "$(get "$route")" "error Email address is not allowed"; done
check "email headers" "$(get missing)" "error Missing email headers or header separator"
check "rate first" "$(get RL)" '{"success":true}'
check "legacy shares namespace" "$(get OLD)" '{"success":true}'
check "rate blocked across cells" "$(get RL)" '{"success":false}'
check "independent key" "$(get 'RL?other')" '{"success":true}'
version=$(get version)
check "metadata" "$(jq -r '[(.id|length),.tag,(.timestamp|endswith("Z"))]|@csv' <<<"$version")" '64,"sender",true'
check "same version across cells" "$(get version)" "$version"
check "analytics validation" "$(get metrics)" 'undefined:7'
sleep 10.1
check "rate window expires" "$(get RL)" '{"success":true}'
check "analytics bloat" "$(get 'bloat?n=200')" "bloated 200"
check "app storage writes still work" "$(get local)" "in@example.org:body"
for o in 0 5000 10000 15000 20000 25000 30000 35000 40000 45000 50000 55000 60000 65000; do check "fill past the key bound $o" "$(get "fill?n=5000&o=$o")" "filled 5000"; done
check "key under its limit admitted past the bound" "$(get 'RL?after-fill')" '{"success":true}'
check "evicted key starts over under its limit" "$(get 'RL?fill-0')" '{"success":true}'
stop
python3 - "$work/data" <<'PY' || failed=1
import json, sqlite3, sys
from pathlib import Path
for f in Path(sys.argv[1]).glob('part-*/$RateLimit/*.sqlite'):
    with sqlite3.connect(f) as db:
        assert db.execute("select count(*) from sqlite_master where name='admissions'").fetchone() == (0,), f
print("ok    rate limiter writes nothing")
files = list(Path(sys.argv[1]).glob('part-*/$Analytics/*.sqlite'))
assert len(files) == 1, files
size = files[0].stat().st_size
assert size < 20_000_000, size
with sqlite3.connect(files[0]) as db:
    rows = db.execute('select point from points').fetchall()
assert len(rows) == 201, len(rows)
first = json.loads(rows[0][0])
assert (first['index'], first['doubles'], first['blobs']) == ('ok', [2.5], ['aGk=', 'AQI=', 'AAEC/w==']), first
assert isinstance(first['at'], int)
assert all(json.loads(r[0])['index'].startswith('b') for r in rows[1:])
print("ok    analytics keeps one JSON row per point")
PY
start "$app" --service "$service" --email-endpoint "http://127.0.0.1:$((peer + 1))/mail/ai/run/"
check "limits reset with the process" "$(get RL)" '{"success":true}'
check "webhook send" "$(get webhook)" sent
check "webhook path and body" "$(cat "$work/received")" "/mail/ai/run/:out@example.org:in@example.org:body"
check "second webhook send" "$(get webhook)" sent
check "one webhook connection" "$(cat "$work/webhook-ports")" 1
check "stable version after restart" "$(get version)" "$version"

echo "# outbound HTTP/2 and mTLS sockets"
crash
kill "$server"
peer=$((port + 5))
node tests/bindings/transport.mjs "$work" "$peer" >"$work/transport-log" 2>&1 &
server=$!
for _ in $(seq 100); do [[ -e "$work/transport-ready" ]] && break; sleep 0.05; done
SSL_CERT_FILE="$work/ca.pem" fresh "$app" --service "$service" --cells 3 --allow-fetch 127.0.0.1 \
    --allow-connect "127.0.0.1:$((peer + 2))" --allow-connect "127.0.0.1:$((peer + 3))" \
    --mtls-cert "client=$work/client.pem,$work/client.key"
check "H2 multiplexes twelve streams in one TLS handshake with peer limit four" "$(get "h2-burst?port=$peer")" "1:1:4:25:true"
check "H2 isolates anonymous and certificate sessions" "$(get "h2-isolation?port=$peer")" "none:blade-client:true"
check "anonymous fetch cannot reuse an authenticated H2 session" "$(get "h2-auth-first?port=$((peer + 4))")" "none:blade-client:true"
check "H2 decodes compressed streaming bodies" "$(get "h2-large?port=$peer")" "1048576:true"
check "H2 response flow control" "$(get "h2-stream?port=$peer")" "2097152:true"
for route in h2-upload h2-replay; do
    check "$route" "$(get "$route?port=$peer")" "1048576"
done
check "GOAWAY replays an unprocessed upload and drains an accepted stream once" "$(get "h2-goaway?port=$peer")" "1048576:1"
for route in h2-denied h2-cert-redirect; do
    result=$(get "$route?port=$peer")
    check "$route" "${result%% *}" error
done
check "mTLS WebSocket" "$(get "mtls-ws?port=$((peer + 1))")" "blade-client"
check "mTLS TCP" "$(get "mtls-tcp?port=$((peer + 2))")" "blade-client:hello"
check "mTLS STARTTLS" "$(get "mtls-starttls?port=$((peer + 3))")" "blade-client:hello"
for pair in "anonymous-ws:$((peer + 1))" "anonymous-tcp:$((peer + 2))" "mtls-off:$((peer + 2))" "mtls-tcp-denied:$((peer + 1))" "mtls-tcp-missing:$((peer + 2))"; do
    result=$(get "${pair%:*}?port=${pair##*:}")
    check "reject $pair" "${result%% *}" error
done
SSL_CERT_FILE="$work/ca.pem" fresh "$app" --service "$service" --allow-fetch 127.0.0.1 --allow-fetch localhost
check "H2 isolates hosts and ports" "$(get "h2-host?port=$peer")" 3
