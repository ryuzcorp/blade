# Cron triggers, queues and outgoing fetch.
echo "# cron"
cp -r tests/cron "$work/cron"
{ cat js/system/schedule.ts; echo 'export { _nextRun, _parseCron };'; } >"$work/cron/schedule.ts"
fresh "$work/cron" --service tests/services/auth
check_app cron ""
for _ in $(seq 70); do [[ $(get runs | jq length) -ge 2 ]] && break; sleep 1; done
check "a run that fails is made again" "$(get runs)" '[["* * * * *",0],["* * * * *",0]]'
check "the same trigger runs on the service too" "$(get service-cron)" '["auth","* * * * *",0,{}]'

# A run that beta.1 planned: triggers were strings, without the Worker they belong to.
stop
python3 - "$work/data" <<'PY'
import glob, json, sqlite3, sys, time
past = (int(time.time() // 60) * 60 - 300) * 1000
for path in glob.glob(sys.argv[1] + "/part-*/$Cron/*.sqlite"):
    con = sqlite3.connect(path)
    run = {"at": past, "crons": ["* * * * *"], "tries": 1, "triggers": json.dumps(["* * * * *"])}
    con.execute("UPDATE _blade_kv SET v = ? WHERE k = 'run'", (json.dumps(run),))
    con.execute("UPDATE _blade_meta SET alarm = ?", (past,))
    con.commit(); con.close()
for path in glob.glob(sys.argv[1] + "/part-*/alarms.sqlite"):
    con = sqlite3.connect(path)
    con.execute("UPDATE alarms SET due = ? WHERE k LIKE '$Cron/%'", (past,))
    con.commit(); con.close()
PY
start "$work/cron"
for _ in $(seq 50); do [[ $(get runs | jq length) -ge 3 ]] && break; sleep 0.1; done
check "an overdue run survives the upgrade from beta.1" "$(get runs | jq '.[-1][1]')" 0

echo "# queues"
fresh tests/apps/queues --cells 4
check "pull is off without a token" "$(curl -s -o /dev/null -w '%{http_code}' -d '{}' "localhost:$port/queues/pull/messages/pull")" 404
check "the exact sendBatch byte limit" "$(get limits | jq -c '[.backlogCount,.backlogBytes]')" '[2,262144]'
check "four messages waiting for pull" "$(get seed | jq .backlogCount)" 4
stop
# Restore the messages table of a release before leases.
python3 - "$work/data" <<'PY' || failed=1
import pathlib, sqlite3, sys
for path in pathlib.Path(sys.argv[1]).glob("part-*/$Queue/*.sqlite"):
    with sqlite3.connect(path) as db:
        db.execute("UPDATE _blade_meta SET build = NULL, snapshot = NULL")
        db.execute("DROP INDEX messages_lease")
        db.execute("DROP INDEX messages_expiry")
        for column in ("lease_id", "leased_until", "size"):
            db.execute("ALTER TABLE messages DROP COLUMN " + column)
PY
echo 'BLADE_QUEUE_TOKEN=test-token' >"$work/secrets"
mkdir "$work/service"
cp tests/services/routed.js "$work/service/worker.js"
echo '{"name":"api","main":"worker.js","route":"/queues/*","vars":{"NAME":"api"}}' >"$work/service/wrangler.json"
start tests/apps/queues --cells 4 --secrets "$work/secrets" --service "$work/service" --trust-proxy 127.0.0.1/32
check "the service owns /queues/* except for pull and ack" "$(get queues/other)" api
check "the queue token stays out of env" "$(get secret)" undefined
python3 tests/apps/queues/pull.py "$port" || failed=1
check_app queues concurrent
check "a Worker that takes over 30 seconds acknowledges its message once" "$(get slow)" '[true,[1],0]'
check_app queues ""
check "stop with a batch on its way" "$(get interrupt)" '[1]'
crash
# Let the lease expire while the node is down.
python3 - "$work/data" <<'PY' || failed=1
import pathlib, sqlite3, sys, time
past = int(time.time() * 1000) - 1
for path in pathlib.Path(sys.argv[1]).glob("part-*/$Queue/*.sqlite"):
    with sqlite3.connect(path) as db:
        if db.execute("SELECT name FROM _blade_meta").fetchone()[0] != "jobs":
            continue
        lease, expiry, sent = db.execute("SELECT lease_id, leased_until, sent FROM messages WHERE body LIKE '%interrupted%'").fetchone()
        assert lease and expiry - sent >= 30000
        db.execute("UPDATE messages SET leased_until = ? WHERE lease_id = ?", (past, lease))
        db.execute("UPDATE _blade_meta SET alarm = ?", (past,))
        break
else:
    raise AssertionError("no jobs queue")
for path in pathlib.Path(sys.argv[1]).glob("part-*/alarms.sqlite"):
    with sqlite3.connect(path) as db:
        db.execute("UPDATE alarms SET due = ? WHERE k LIKE '$Queue/%'", (past,))
PY
BLADE_QUEUE_TOKEN=test-token start tests/apps/queues
check "the expired batch resumes with the same id" "$(get redelivered)" '[true,2]'
check "a token from the process environment" "$(curl -s -w '%{http_code}' -o /dev/null -H 'Authorization: Bearer test-token' -d '{}' "localhost:$port/queues/pull/messages/pull")" 200

echo "# fetch"
python3 tests/fetch/server.py 8790 &
server=$!
for _ in $(seq 100); do curl -s -o /dev/null localhost:8790/length && break; sleep 0.05; done
fresh tests/fetch --allow-fetch localhost
check_app fetch ""
check "a decoded br body can be passed on" "$(curl -s --compressed "localhost:$port/proxy-br")" "information compression international development transformation dictionary example"
check "a producer may use one buffer for all its chunks" "$(get refilled | fold -w1 | uniq -c | tr -s ' \n' ' ')" " 600000 A 600000 B 600000 C 600000 D "
for path in proxy again manual; do
    check "a client can read what was compressed: $path" "$(curl -s --compressed "localhost:$port/$path" || echo "curl: $?")" "$([[ $path = manual ]] && echo by hand || echo compressed text)"
done
fresh tests/fetch --allow-fetch '*'
check "* does not allow the operator's own network" "$(get alone)" "TypeError: fetch failed: no public address for localhost"
egress=/proc/$(processes egress | tail -1)
check "jail of egress: neither the app nor its data" "$(ls "$egress/root" | grep -vx 'lib\|lib64' | tr '\n' ' ')" "blade dev etc "
fresh tests/fetch
check "nothing is allowed unless it is asked for" "$(get alone)" "TypeError: Outbound fetch is disabled; start blade with --allow-fetch HOST"
kill "$server"

echo "# OpenTelemetry"
mkdir -p "$work/otel"
cp tests/otel/worker.js "$work/otel/worker.js"
jq -n --arg collector "http://127.0.0.1:$((port + 11))" --arg outbound "http://localhost:$((port + 12))" '{
  name:"otel-test",main:"worker.js",compatibility_date:"2026-12-23",compatibility_flags:["nodejs_compat"],
  vars:{COLLECTOR:$collector,OUTBOUND:$outbound},observability:{enabled:true},
  durable_objects:{bindings:[{name:"OBJECT",class_name:"Counter"}]},
  migrations:[{tag:"v1",new_sqlite_classes:["Counter"]}],
  services:[{binding:"SERVICE",service:"otel-test",entrypoint:"Service"}]
}' >"$work/otel/wrangler.json"
python3 tests/otel/collector.py "$((port + 11))" "$((port + 12))" "$work/otel.jsonl" &
server=$!
for _ in $(seq 100); do curl -s -o /dev/null "127.0.0.1:$((port + 11))" && break; sleep 0.05; done
BLADE_OTEL_HEADERS='Authorization=Bearer otel-test==' fresh "$work/otel" --cells 1 --otel-endpoint "http://127.0.0.1:$((port + 11))" --allow-fetch localhost
otel_answer=$(curl -sf -H 'traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' -H 'tracestate: vendor=value' "localhost:$port/run")
check "collector authority does not grant Worker fetch access" "$(jq -r .blocked <<<"$otel_answer")" true
check "outbound fetch carries the incoming trace ID and a new span" "$(jq -r '.traceparent | test("^00-4bf92f3577b34da6a3ce929d0e0e4736-[a-f0-9]{16}-01$")' <<<"$otel_answer")" true
check "uncaught exception still answers" "$(curl -s -o /dev/null -w '%{http_code}' "localhost:$port/error")" 500
python3 tests/otel/verify.py "$work/otel.jsonl" || failed=1
stop

# No fetch allowlist is needed for either signal.
BLADE_OTEL_HEADERS='Authorization=Bearer otel-test==' start "$work/otel" --cells 1 --otel-endpoint "http://127.0.0.1:$((port + 11))"
before=$(wc -l <"$work/otel.jsonl")
get simple >/dev/null
for _ in $(seq 100); do [[ $(wc -l <"$work/otel.jsonl") -gt $before ]] && break; sleep 0.05; done
check "operator export works without allow-fetch" "$([[ $(wc -l <"$work/otel.jsonl") -gt $before ]] && echo yes)" yes
stop
jq '.observability.head_sampling_rate = 0' "$work/otel/wrangler.json" >"$work/zero.json"
mv "$work/zero.json" "$work/otel/wrangler.json"
before=$(wc -l <"$work/otel.jsonl")
start "$work/otel" --cells 1 --otel-endpoint "http://127.0.0.1:$((port + 11))"
get simple >/dev/null
sleep 0.2
check "zero head sampling suppresses both signals" "$(wc -l <"$work/otel.jsonl")" "$before"
stop
jq '.observability.head_sampling_rate = 1' "$work/otel/wrangler.json" >"$work/full.json"
mv "$work/full.json" "$work/otel/wrangler.json"
start "$work/otel" --cells 1 --otel-endpoint "http://127.0.0.1:$((port + 13))"
check "unreachable collector does not block the response" "$(curl -sf --max-time 2 "localhost:$port/simple")" ok
kill "$server"
