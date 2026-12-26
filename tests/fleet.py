#!/usr/bin/env python3
"""Runs several nodes on one bucket and takes them away in every way."""
import hashlib, json, os, signal, socket, struct, subprocess, threading, time, urllib.request
from pathlib import Path
from nodes import ENDPOINT, ROOT, S3_PORT, Node, bucket, in_background, run, took, work
from websocket import Socket

failed = False


def check(name, got, want=True):
    global failed
    if got == want:
        print(f"ok    fleet: {name}", flush=True)
    else:
        failed = True
        print(f"FAIL  fleet: {name}\n      got:  {got!r:.300}\n      want: {want!r:.300}", flush=True)


def together():
    a, b = Node(1), Node(2)
    check("an object is the same from every node", [a.get("add/one/x"), b.get("add/one/y"), a.get("list/one"), b.get("remember/one")], ["1", "2", "x,y", "2"])

    def add(node, who):
        for i in range(50):
            node.get(f"add/busy/{who}{i}")
    threads = [threading.Thread(target=add, args=(node, who)) for node, who in ((a, "a"), (b, "b"), (a, "c"), (b, "d"))]
    for t in threads: t.start()
    for t in threads: t.join()
    written = b.get("list/busy").split(",")
    check("200 writes from both nodes at once", (len(written), len(set(written))), (200, 200))
    check("a chain of writes and timers", b.get("steps/chain/20"), "20")
    a.get("put/key/value")
    check("KV is shared", b.get("get/key"), "value")
    data = os.urandom(6_000_000)
    a.get("upload/file", data)
    check("R2 is shared, 6 MB", b.get("download/file") == data)
    a.get("add/stream/x")
    check("bodies stream between nodes", b.get("fetch/stream", data) == data)

    a.get("add/talk/first")
    stranger = socket.create_connection(("127.0.0.1", 8901), 5)
    stranger.recv(1000)
    head = json.dumps({"t": "join", "node": "someone", "key": "11" * 32, "proof": "00" * 32}).encode()
    stranger.sendall(struct.pack(">II", len(head) + 4, len(head)) + head)
    check("a node that does not know the secret is turned away", stranger.recv(1000), b"")

    if not ENDPOINT:
        tap = socket.create_server(("127.0.0.1", 0))
        tap_port = tap.getsockname()[1]
        tap_lock = threading.Lock()
        seen, tamper = [], [False]

        def pipe(src, dst, outbound):
            greeted = 0
            buf = bytearray()
            try:
                while chunk := src.recv(65536):
                    buf += chunk
                    while greeted < (1 if outbound else 2) and len(buf) >= 8:
                        rest, = struct.unpack(">I", buf[:4])
                        if len(buf) < 4 + rest: break
                        dst.sendall(buf[:4 + rest])
                        del buf[:4 + rest]
                        greeted += 1
                    if greeted >= (1 if outbound else 2) and buf:
                        raw = bytearray(buf)
                        buf.clear()
                        with tap_lock:
                            seen.append(bytes(raw))
                            if tamper[0]:
                                raw[-1] ^= 1
                                tamper[0] = False
                        dst.sendall(raw)
            except OSError:
                pass
            finally:
                for s in (src, dst):
                    try: s.shutdown(socket.SHUT_RDWR)
                    except OSError: pass
                src.close()

        def accept_tap():
            while True:
                try: client, _ = tap.accept()
                except OSError: return
                try:
                    upstream = socket.create_connection(("127.0.0.1", 8901), 5)
                except OSError:
                    client.close()
                    continue
                threading.Thread(target=pipe, args=(client, upstream, True), daemon=True).start()
                threading.Thread(target=pipe, args=(upstream, client, False), daemon=True).start()

        threading.Thread(target=accept_tap, daemon=True).start()
        bucket(rewrite={"127.0.0.1:8901": f"127.0.0.1:{tap_port}"})
        a.get("add/confidential/plain-secret-value")
        c_tap = Node(5)
        got = c_tap.get("list/confidential")
        with tap_lock: post_greeting = b"".join(seen)
        check("frames between nodes carry no cleartext heads or bodies",
              got == "plain-secret-value" and len(post_greeting) > 0
              and b"plain-secret-value" not in post_greeting and b"confidential" not in post_greeting and b'"t":' not in post_greeting)
        with tap_lock: tamper[0] = True
        refused = c_tap.get("list/confidential")
        recovered = c_tap.get("list/confidential")
        check("a tampered frame drops the link and a fresh link recovers",
              [refused == "plain-secret-value", recovered], [False, "plain-secret-value"])
        c_tap.stop()
        bucket(rewrite={})
        tap.close()

    near, far = Socket(a.port, "/fetch/talk"), Socket(b.port, "/fetch/talk")
    check("WebSockets through another node", [near.echo(b"hi"), far.echo(b"ho"), near.echo(b"hm")], [(1, b"hi 2"), (1, b"ho 3"), (1, b"hm 4")])
    a.crash()
    check("they close when the object's node dies", far.receive(), (8, b"\x03\xf4The app was stopped and will restart"))

    count, seconds = took(lambda: b.get("list/busy"))
    check("a dead node's objects come back with every write", sorted(count.split(",")), sorted(written))
    check(f"within 15 seconds ({seconds:.1f})", seconds < 15)
    check("and go on", [b.get("add/busy/z"), b.get("get/key"), b.get("download/file") == data], ["201", "value", True])
    return b


def restarts(b):
    c = Node(1)
    check("a new node finds them", c.get("list/one"), "x,y")
    c.get("add/mine/x")
    c.crash()
    c = Node(1, c.data)
    count, seconds = took(lambda: c.get("add/mine/y"))
    check(f"a node that restarts has its own at once ({seconds:.1f} s)", (count, seconds < 3), ("2", True))

    [c.get("add/sleeper/x") for _ in range(3)]
    time.sleep(12)
    c.stop()
    memory, seconds = took(lambda: b.get("remember/sleeper"))
    check(f"memory moves with a hibernated object ({seconds:.1f} s)", (memory, seconds < 3), ("3", True))

    c = Node(1, c.data)
    c.get("add/cell/x")
    for pid in c.role("cell"): os.kill(pid, signal.SIGKILL)
    time.sleep(2)
    check("a cell that dies loses nothing", c.get("add/cell/y"), "2")

    c.get("wake/alarm/2000")
    c.crash()
    time.sleep(24)
    check("an alarm runs once although its node died", b.get("list/alarm"), "alarm")
    return b


def merging(b):
    for i in range(300): b.get(f"churn/heavy/{i}")
    [b.get("add/heavy/x") for _ in range(20)]
    time.sleep(1)
    changes = [k for k in bucket()["keys"] if "/Thing/" in k and k.endswith(".ltx")]
    most = max(sum(k.startswith(p) for k in changes) for p in {k.split("/ltx/")[0] for k in changes})
    check(f"changes are merged (at most {most} files)", most < 40)
    b.crash()
    d = Node(3)
    check("and restored from what is left", (d.get("list/heavy"), d.get("churn/heavy/300")), (",".join("x" * 20), "40"))
    return d


def outages(d):
    d.get("add/outage/x")
    bucket(down=True)
    thread, out = in_background(lambda: d.get("add/outage/y"))
    time.sleep(3)
    check("no answer while the bucket cannot be reached", out, {})
    bucket(down=False)
    thread.join()
    check("the answer comes once it can", out.get("result"), "2")

    e = Node(4)
    d.get("add/split/x")
    d.signal(signal.SIGSTOP)
    count, seconds = took(lambda: e.get("add/split/y"))
    check(f"a node that hangs is replaced ({seconds:.1f} s)", count, "2")
    thread, out = in_background(lambda: d.get("add/split/late", timeout=8))
    d.signal(signal.SIGCONT)
    thread.join()
    check("and cannot confirm a write when it wakes up", out["result"] not in ("2", "3"))
    check("it ends instead", d.process.wait(20) != 0)
    check("what counts is what the new one has", e.get("list/split"), "x,y")

    fleet = e.role("fleet")[0]
    root = sorted(os.listdir(f"/proc/{fleet}/root"))
    check("the process with the credentials does not see the app", "app" not in root and "data" in root)
    seen = "".join(open(f"/proc/{pid}/cmdline").read() for pid in e.processes())
    check("the secret is on no command line", "secret" not in seen)
    bucket(down=True)
    check("a node that loses the bucket for long ends", e.process.wait(30) != 0)
    bucket(down=False)


def deployments():
    """Both cells of each node change under load, with a call to a service and a write on every request."""
    app, service = Path(work) / "app", Path(work) / "auth"
    app.mkdir()
    service.mkdir()
    (app / "src").mkdir()
    (app / "wrangler.jsonc").write_text(json.dumps({
        "main": "src/main.js", "services": [{"binding": "AUTH", "service": "auth"}],
        "durable_objects": {"bindings": [{"name": "THINGS", "class_name": "Thing"}]},
    }))
    (service / "wrangler.json").write_text('{"name":"auth"}')
    (app / "src/main.js").write_text("""
import { DurableObject } from "cloudflare:workers";
import { version } from "./version.js";
// <Error> is part of the program, not an S3 error.
export class Thing extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.memory = 0;
        ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log(value TEXT)");
    }
    write(value) {
        this.ctx.storage.sql.exec("INSERT INTO log VALUES (?)", value);
        this.memory++;
        return version;
    }
    read() {
        return [version, this.memory, this.ctx.storage.sql.exec("SELECT value FROM log").toArray().map(r => r.value)];
    }
}
export default {
    async fetch(request, env) {
        const [, method, name, value] = new URL(request.url).pathname.split("/");
        if (method === "up") return new Response(version);
        const object = env.THINGS.getByName(name);
        if (method === "read") return Response.json(await object.read());
        return new Response(version + await object.write(value) + await env.AUTH.version());
    }
};
""")
    base = f"http://127.0.0.1:{S3_PORT}"
    flags = ["--bucket", "s3://test/deploy", "--endpoint", base]
    env = dict(os.environ, AWS_ACCESS_KEY_ID="key", AWS_SECRET_ACCESS_KEY="secret")
    blade = f"{ROOT}/bin/blade"

    def deploy(version, extra=""):
        (app / "src/version.js").write_text(f'export const version = "{version}"; ' + extra)
        (service / "worker.js").write_text('import { WorkerEntrypoint } from "cloudflare:workers";\n'
            'export default class extends WorkerEntrypoint { version() { return "' + str(version) + '"; } }')
        subprocess.run([blade, "deploy", app, "--service", service, *flags], env=env, check=True, timeout=30)
        with urllib.request.urlopen(base + "/test/deploy/app.json") as answer:
            pointer = json.load(answer)
        sha = pointer["sha256"]
        with urllib.request.urlopen(base + f"/test/deploy/apps/{sha}.bundle") as answer:
            data = answer.read()
        assert pointer == {"format": 1, "services": 1, "sha256": hashlib.sha256(data).hexdigest()}
        return sha

    empty = subprocess.run([blade, "serve", *flags, "--data", f"{work}/empty", "--port", "0"],
                           env=env, capture_output=True, timeout=30)
    check("an empty bucket needs an app", empty.returncode == 1 and b"app.json" in empty.stderr)
    # Invalid input must not even probe the bucket.
    (service / "worker.js").write_text("export default {};")
    (app / "src/version.js").symlink_to("/etc/hosts")
    before = bucket()["requests"]
    bad = subprocess.run([blade, "deploy", app, "--service", service, *flags], env=env, capture_output=True, timeout=30)
    check("deploy refuses a link before touching S3", bad.returncode == 1 and b"regular file" in bad.stderr and bucket()["requests"] == before)
    (app / "src/version.js").unlink()
    local = Node(8, prefix="deploy", cells=1)
    check("with no deployment the local app runs", local.get("up"), "up")
    first = deploy(1)
    end = time.monotonic() + 15
    while time.monotonic() < end and local.get("up") == "up": time.sleep(0.1)
    check("the first deploy replaces the local app", local.get("up"), "1")
    local.stop()
    check("deploying the same files gives the same digest", deploy(1), first)
    nodes = [Node(i, app=None, prefix="deploy") for i in [6, 7]]
    check("both nodes boot from the bucket", [n.get("up") for n in nodes], ["1", "1"])
    check("a v1 write", nodes[0].get("write/cold/old"), "111")
    time.sleep(12)
    check("v1 hibernated", "hibernated Thing/" in Path(work, "log").read_text())
    stop = threading.Event()
    writes, errors = [], []

    def client(i):
        try:
            while not stop.is_set():
                value = f"{i}-{len(writes)}"
                result = nodes[i % 2].get(f"write/hot/{value}", timeout=15)
                if len(result) != 3 or set(result) - set("12"): errors.append(result)
                writes.append(value)
                time.sleep(0.01)
        except Exception as e:
            errors.append(str(e))

    threads = [threading.Thread(target=client, args=(i,)) for i in range(4)]
    for thread in threads: thread.start()
    try:
        time.sleep(0.2)
        second = deploy(2)
        end = time.monotonic() + 30
        while time.monotonic() < end:
            if all(not Path(n.data, "replicas/apps", first).exists() for n in nodes): break
            time.sleep(0.1)
        check("both nodes finished rolling and retired v1", all(
            not Path(n.data, "replicas/apps", first).exists() and
            Path(n.data, "replicas/apps/current").read_text() == second + " 1" for n in nodes))
    finally:
        stop.set()
        for thread in threads: thread.join()
    check(f"{len(writes)} concurrent calls through the change", (errors, len(writes) > 4), ([], True))
    check("all writes occur once", sorted(json.loads(nodes[0].get("read/hot"))[2]), sorted(writes))
    check("v2 has the old rows but no v1 memory", json.loads(nodes[1].get("read/cold")), ["2", 0, ["old"]])
    check("every Worker, object and service runs v2", [n.get("write/new/x") for n in nodes for _ in range(4)], ["222"] * 8)

    before = [set(n.role("cell")) for n in nodes]
    wrong = "0" * 64
    for key, body in [(f"apps/{wrong}.bundle", b"damaged"),
                      ("app.json", json.dumps({"format": 1, "sha256": wrong, "services": 1}).encode())]:
        with urllib.request.urlopen(urllib.request.Request(base + "/test/deploy/" + key, body, method="PUT")): pass
    end = time.monotonic() + 10
    while time.monotonic() < end and Path(work, "log").read_text().count("Bad app bundle") < 2: time.sleep(0.1)
    check("a wrong digest leaves the running cells and current app alone",
          "Bad app bundle" in Path(work, "log").read_text() and all(
              set(n.role("cell")) == old and Path(n.data, "replicas/apps/current").read_text() == second + " 1"
              for n, old in zip(nodes, before)))

    deploy(3, 'throw new Error("broken deployment");')
    end = time.monotonic() + 20
    while time.monotonic() < end:
        if Path(work, "log").read_text().count("Keeping the previous app") >= 2: break
        time.sleep(0.1)
    check("a bad app rolls back", all(n.get("write/new/x") == "222" for n in nodes)
          and all(len(old & set(n.role("cell"))) == 1 for old, n in zip(before, nodes)))
    for n in nodes: n.stop()


def everything():
    if not ENDPOINT: deployments()
    outages(merging(restarts(together())))
    return not failed


run(everything)
