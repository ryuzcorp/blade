import json
import pathlib
import re
import sys
import time

path = pathlib.Path(sys.argv[1])
trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
parent_id = "00f067aa0ba902b7"


def verify():
    batches = [json.loads(line) for line in path.read_text().splitlines()]
    spans, logs = [], []
    for batch in batches:
        assert batch["type"] == "application/json"
        assert batch["auth"] == "Bearer otel-test=="
        data = batch["data"]
        if batch["path"] == "/v1/traces":
            for resource in data["resourceSpans"]:
                assert {"key": "service.name", "value": {"stringValue": "otel-test"}} in resource["resource"]["attributes"]
                for scope in resource["scopeSpans"]:
                    spans.extend(scope["spans"])
        elif batch["path"] == "/v1/logs":
            for resource in data["resourceLogs"]:
                for scope in resource["scopeLogs"]:
                    logs.extend(scope["logRecords"])
        else:
            raise AssertionError(batch["path"])
    correlated = [s for s in spans if s["traceId"] == trace_id]
    roots = [s for s in correlated if s.get("parentSpanId") == parent_id]
    assert roots, "incoming traceparent lost"
    children = [s for s in correlated if s["kind"] == 3]
    assert len(children) >= 4, "fetch, blocked fetch, DO and service child spans"
    assert len([s for s in correlated if s["kind"] == 2 and s.get("parentSpanId") in {c["spanId"] for c in children}]) >= 2, "DO and service server spans inherit their client spans"
    assert roots[0]["traceState"] == "vendor=value"
    assert any(a["key"] == "faas.cpu_time_ns" for a in roots[0]["attributes"])
    for span in spans:
        assert re.fullmatch("[0-9a-f]{32}", span["traceId"])
        assert re.fullmatch("[0-9a-f]{16}", span["spanId"])
        assert int(span["endTimeUnixNano"]) >= int(span["startTimeUnixNano"]) > 0
    assert any(s["status"]["code"] == 2 and any(e["name"] == "exception" for e in s["events"]) for s in spans), "exception event and error status"
    assert any(l["traceId"] == trace_id and l["spanId"] in {s["spanId"] for s in roots} and "otel console" in l["body"]["stringValue"] for l in logs)
    assert any("diagnostics.channel" == a["key"] for l in logs for a in l["attributes"])
    assert any("object log" in l["body"]["stringValue"] for l in logs)
    assert any("service log" in l["body"]["stringValue"] for l in logs)


deadline = time.monotonic() + 10
while True:
    try:
        verify()
        break
    except (AssertionError, FileNotFoundError, json.JSONDecodeError):
        if time.monotonic() >= deadline:
            raise
        time.sleep(0.05)
print("ok    OTLP traces, child spans, logs, diagnostics and exceptions")
