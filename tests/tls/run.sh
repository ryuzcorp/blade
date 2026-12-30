#!/usr/bin/env bash
# A private identity outside every directory the child processes can see.
set -euo pipefail
cd "$(dirname "$0")/../.."
port=${PORT:-8799}
. tests/e2e/lib.sh
trap 'set +e; crash; rm -rf "$work"' EXIT
umask 077
identity() {
    timeout -k 2 15 openssl req -x509 -newkey "$1" -nodes -days 1 -subj /CN=localhost -addext "basicConstraints=critical,CA:FALSE" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1" \
        -keyout "$work/$2.key" -out "$work/$2.crt" >/dev/null 2>&1
}
identity ec:<(openssl ecparam -name prime256v1) first
identity rsa:2048 next
cp "$work/first.crt" "$work/current.crt"
cp "$work/first.key" "$work/current.key"
echo invalid >"$work/bad"
serve=(./bin/blade serve tests/tls/app --port "$port" --data "$work/data" --cells 2)
refuse() {
    local why=$1
    shift
    if timeout -k 2 10 "${serve[@]}" "$@" >"$work/error" 2>&1 || ! grep -q -- "$why" "$work/error"; then
        cat "$work/error"
        exit 1
    fi
}
refuse "together" --tls-key "$work/current.key"
refuse "together" --tls-cert "$work/current.crt"
refuse "PEM" --tls-cert "$work/bad" --tls-key "$work/current.key"
refuse "PEM" --tls-cert "$work/current.crt" --tls-key "$work/bad"
refuse "PEM" --tls-cert "$work/current.crt" --tls-key "$work/next.key"
refuse "outside" --tls-cert "$work/current.crt" --tls-key tests/tls/app/worker.js
ln "$work/current.key" "$work/alias"
refuse "hard links" --tls-cert "$work/current.crt" --tls-key "$work/current.key"
rm "$work/alias"
echo "ok    TLS options and invalid identities"

"${serve[@]}" --tls-cert "$work/current.crt" --tls-key "$work/current.key" >"$work/log" 2>&1 &
front=$!
for _ in $(seq 200); do
    grep -q "listening on https://" "$work/log" && break
    kill -0 "$front" 2>/dev/null || { cat "$work/log"; exit 1; }
    sleep 0.05
done
grep -q "listening on https://" "$work/log" || { cat "$work/log"; exit 1; }
url="https://127.0.0.1:$port"
check "curl h2 and HTTPS URL" "$(curl --noproxy '*' -ksSf --max-time 10 --http2 -w ' %{http_version}' "$url/probe")" "$url/probe 2"
check "TLS 1.3 HTTP/1.1" "$(curl --noproxy '*' -ksSf --max-time 10 --tlsv1.3 --http1.1 -w ' %{http_version}' "$url/probe")" "$url/probe 1.1"
for protocol in 1.1 2; do
    info=$(curl --noproxy '*' -ksSf --max-time 10 "--http$protocol" -H "CF-Connecting-IP: 1.2.3.4" -H "X-Forwarded-Proto: http" "$url/client")
    check "TLS HTTP/$protocol peer and cf" "$(jq -c '.[0:4]' <<<"$info")" "[\"127.0.0.1\",\"https:\",\"HTTP/$protocol\",\"TLSv1.3\"]"
    check "TLS HTTP/$protocol cipher" "$(jq -r '.[4] | startswith("AEAD-")' <<<"$info")" true
done
check "HTTPS without ALPN" "$(curl --noproxy '*' -ksSf --max-time 10 --no-alpn -w ' %{http_version}' "$url/probe")" "$url/probe 1.1"
if curl --noproxy '*' -ksSf --max-time 5 --tls-max 1.2 "$url/probe" >/dev/null 2>&1; then
    echo "FAIL  accepted TLS before 1.3"
    exit 1
fi
for role in front cell; do
    pids=$(processes "$role")
    [[ -n $pids ]]
    for pid in $pids; do
        [[ ! -e /proc/$pid/root$work/current.key ]]
        visible=$(find "/proc/$pid/root/" -samefile "$work/current.key" -print -quit)
        check "TLS $role has no key file" "$visible" ""
        if grep -aFq "$work/current.key" "/proc/$pid/cmdline"; then exit 1; fi
        check "TLS $role seccomp" "$(awk '/^Seccomp:/{print $2}' "/proc/$pid/status")" 2
    done
done
before=$(processes front)
cells=$(processes cell)
NODE_EXTRA_CA_CERTS="$work/first.crt" timeout -k 2 50 node tests/tls/client.mjs "$port" "$front" "$work" || { cat "$work/log"; exit 1; }
check "front survived" "$(processes front)" "$before"
check "cells survived" "$(processes cell)" "$cells"
timeout -k 2 15 node tests/tls/drain.mjs "$port" "$front" || { cat "$work/log"; exit 1; }
timeout 16 tail --pid="$front" -f /dev/null
wait "$front"
front=""
if ipv6_available; then
    url="https://[::1]:$port"
    "${serve[@]}" --host ::1 --tls-cert "$work/first.crt" --tls-key "$work/first.key" >"$work/log" 2>&1 &
    front=$!
    for _ in $(seq 200); do
        grep -Fq "listening on $url" "$work/log" && break
        kill -0 "$front" 2>/dev/null || { cat "$work/log"; exit 1; }
        sleep 0.05
    done
    grep -Fq "listening on $url" "$work/log" || { cat "$work/log"; exit 1; }
    check "IPv6 TLS 1.3 h2 authority" "$(curl --noproxy '*' --cacert "$work/first.crt" -sSf --max-time 10 --tlsv1.3 --http2 -w ' %{http_version}' "$url/probe")" "$url/probe 2"
    # Node 22's checkServerIdentity passes IPv6 literals through domainToASCII and loses the address.
    PYTHONPATH=tests timeout -k 2 15 python3 - "$port" "$work/first.crt" <<'PYTHON'
import ssl, sys
from websocket import Socket

port = int(sys.argv[1])
context = ssl.create_default_context(cafile=sys.argv[2])
context.minimum_version = ssl.TLSVersion.TLSv1_3
ws = Socket(port, "/ws", host="::1", tls=context)
assert ws.status == 101
assert ws.echo(b"hello") == (1, f"https://[::1]:{port}/ws hello".encode())
ws.s.close()
print("ok    IPv6 wss over TLS 1.3")
PYTHON
    stop
fi
exit "$failed"
