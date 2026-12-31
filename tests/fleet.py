#!/usr/bin/env python3
"""Runs several nodes on one bucket and takes them away in every way."""
import hashlib, json, os, signal, socket, sqlite3, struct, subprocess, threading, time, urllib.request
from pathlib import Path
from nodes import BUCKET, ENDPOINT, FIRST, ROOT, S3_PORT, S3_SECRET, Node, bucket, in_background, run, took, work
from websocket import Socket

failed = False


def check(name, got, want=True):
    global failed
    if got == want:
        print(f"ok    fleet: {name}", flush=True)
    else:
        failed = True
        print(f"FAIL  fleet: {name}\n      got:  {got!r:.300}\n      want: {want!r:.300}", flush=True)


def eventually(test, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if test(): return True
        time.sleep(0.05)
    return False


def created(node, name):
    """Writes to a new object. Answers which it is in the bucket."""
    before = set() if ENDPOINT else bucket()["owners"].keys()
    node.get(f"add/{name}/first")
    return set() if ENDPOINT else bucket()["owners"].keys() - before


def holds(node, keys):
    """The fleet may give any object to another node, also a new one."""
    if not keys: return True
    now = bucket()["owners"]
    return all(now[k]["node"] == Path(node.data, "replicas/node").read_text() for k in keys)


def bookmarks():
    a = Node(1, prefix="bookmarks")
    check("first version", a.get("add/pitr/first"), "1")
    first = a.get("mark/pitr")
    for i in range(18):
        a.get(f"add/pitr/v{i}")
    undo = a.get(f"restore/pitr/{first}")
    check("a later undo point", undo > first and undo == a.get("mark/pitr"))
    check("scheduling leaves the owner alone", a.get("count/pitr"), "19")
    a.get("reset/pitr")
    check("the owner publishes the restored database", a.get("list/pitr"), "first")
    restored = a.get("mark/pitr")
    check("restore advances the bookmark", restored > undo)
    a.crash()
    b = Node(2, prefix="bookmarks")
    check("another node sees the restored state", b.get("list/pitr"), "first")
    check("the old epoch's undo point still works", b.get(f"restore/pitr/{undo}") >= restored)
    b.stop()
    c = Node(3, prefix="bookmarks")
    check("an unconsumed restore follows the object", c.get("count/pitr"), "19")
    c.stop()


def clean_hibernation():
    if ENDPOINT: return
    a, b = Node(1, prefix="sleep", peers=True), Node(2, prefix="sleep", peers=True)
    name = Path(a.data, "replicas/node").read_text()
    check("only the JS counter changes", [a.get("increment/awake") for _ in range(3)], ["1", "2", "3"])
    check("the counter has no corresponding rows", a.get("count/awake"), "0")
    # Keep the final LTX off the bucket long enough to observe the shutdown barrier.
    before = bucket()["requests"].get("rejected", 0)
    bucket(reject_ltx=True)
    try:
        a.process.terminate()
        check("SIGTERM commits the awake VM", eventually(lambda: bucket()["requests"].get("rejected", 0) > before, 3))
        keys = bucket()["keys"]
        check("the lease stays until the snapshot is stored", a.process.poll() is None
              and f"sleep/nodes/{name}.json" in keys and f"sleep/drained/{name}" not in keys)
    finally:
        bucket(reject_ltx=False)
    check("the owner exits cleanly", a.process.wait(12), 0)
    keys = bucket()["keys"]
    check("the journal drained and the lease is gone", f"sleep/drained/{name}" in keys and f"sleep/nodes/{name}.json" not in keys)
    check("the peer wakes the original VM without running its constructor", b.get("increment/awake", timeout=4), "4")
    b.stop()


def frozen_reads():
    if ENDPOINT: return
    a, b = Node(1, prefix="fence"), Node(2, prefix="fence")
    check("the first node owns v=1", a.get("add/frozen/one"), "1")
    # Hold a read-only turn open across the pause, and queue another on a connected socket.
    thread, reply = in_background(lambda: a.get("later/frozen", timeout=25))
    check("a read has captured the old value", eventually(lambda: a.get("pending/frozen") == "true", 1))
    queued = socket.create_connection(("127.0.0.1", a.port), 3)
    a.signal(signal.SIGSTOP)
    try:
        check("the next owner writes v=2 after expiry", b.get("add/frozen/two", timeout=22), "2")
        queued.sendall(b"GET /count/frozen HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
    finally:
        a.signal(signal.SIGCONT)
    try:
        immediate = a.get("count/frozen", timeout=3)
    except OSError:
        immediate = None
    with queued:
        try:
            answer = queued.recv(4096)
        except ConnectionResetError:
            answer = b""
    thread.join(4)
    check("the thawed owner neither completes nor dispatches a stale read",
          not thread.is_alive() and reply["result"] != "1" and immediate != "1" and b"200 OK" not in answer)
    check("the expired owner steps down", a.process.wait(15) != 0)
    check("only the new value is served", b.get("count/frozen"), "2")
    b.stop()


def bucket_blip():
    if ENDPOINT: return
    a, b = Node(1, prefix="blip", peers=True), Node(2, prefix="blip", peers=True)
    check("first change before a blip", a.get("add/blip/first"), "1")
    def enrolled():
        return any(k.startswith("blip/") and len(v["voters"].split(",")) == 2 for k, v in bucket()["owners"].items())
    check("the peer is enrolled before the outage", eventually(enrolled))
    bucket(fail=100000)
    try:
        time.sleep(3)
        check("both disks confirm during a bucket-wide 503", a.get("add/blip/second", timeout=1), "2")
        time.sleep(1)
    finally:
        bucket(fail=0)
    check("both original nodes survived", a.process.poll() is None and b.process.poll() is None)
    check("the peer can route reads again", b.get("list/blip"), "first,second")
    a.stop()
    check("the confirmed change reached the bucket", b.get("list/blip"), "first,second")
    b.stop()


def rotation():
    if ENDPOINT: return
    a, b = Node(1, prefix="rotate"), Node(2, prefix="rotate")
    check("the original link works", [a.get("add/rotate/x"), b.get("list/rotate")], ["1", "x"])
    url = f"http://127.0.0.1:{S3_PORT}/{BUCKET}/rotate/fleet.json"
    with urllib.request.urlopen(url) as answer:
        record = json.load(answer)
    record["previous_secret"], record["secret"] = record["secret"], os.urandom(32).hex()

    def publish():
        with urllib.request.urlopen(urllib.request.Request(url, json.dumps(record).encode(), method="PUT")): pass

    def current(port):
        with socket.create_connection(("127.0.0.1", port), 2) as sock:
            with sock.makefile("rb") as stream:
                _, size = struct.unpack(">II", stream.read(8))
                challenge = json.loads(stream.read(size))
        return challenge.get("kid") == hashlib.sha256(record["secret"].encode()).hexdigest()

    publish()
    check("both running listeners pick up the new key", eventually(lambda: current(FIRST + 101) and current(FIRST + 102)))
    check("the existing session still works", b.get("add/rotate/y"), "2")
    del record["previous_secret"]
    publish()
    c = Node(3, prefix="rotate")
    check("a new node can dial with only the new key", c.get("list/rotate"), "x,y")
    a.stop()
    b.stop()
    c.stop()


def quorum():
    if ENDPOINT: return
    a, b, c = Node(1, peers=True), Node(2, peers=True), Node(3, peers=True)
    before = set(bucket()["owners"])
    check("first change", a.get("add/quick/first"), "1")
    key, = set(bucket()["owners"]) - before
    def ready():
        owner = bucket()["owners"][key]
        return set(owner["voters"].split(",")) == {Path(n.data, "replicas/node").read_text() for n in (a, b, c)}
    check("the owner has found both peers", eventually(ready))
    ltx = lambda: {name: size for name, size in bucket()["sizes"].items() if name.startswith(key.removesuffix("own.json"))}
    def settled():
        seen = ltx()
        time.sleep(0.2)
        return seen and seen == ltx()
    check("the first change is in the bucket", bool(eventually(settled)))
    base, stored = bucket(), ltx()
    # The server reads a PUT before sleeping. Dropping that request is essential:
    # killing its sender alone would let the server finish the write anyway.
    bucket(write_delay_ms=1500, reject_ltx=True)
    try:
        reply, seconds = took(lambda: a.get("add/quick/second", timeout=3))
        check(f"confirmation ahead of a 1500 ms PUT ({seconds * 1000:.1f} ms)", (reply, seconds < 1.4), ("2", True))
        check("the delayed PUT began", eventually(lambda: bucket()["requests"].get("rejected", 0) > base["requests"].get("rejected", 0)))
        check("the bucket still lacks the changes", ltx(), stored)
        a.crash()
    finally:
        bucket(write_delay_ms=0, reject_ltx=False)
    check("a surviving voter has every confirmed change", b.get("list/quick"), "first,second")
    # Bring the original disk back before starting another round.
    a = Node(1, a.data, peers=True)
    before = set(bucket()["owners"])
    check("another object", c.get("add/power/x"), "1")
    key, = set(bucket()["owners"]) - before
    check("the new voters are recorded", eventually(ready))
    bucket(write_delay_ms=150, reject_ltx=True)
    try:
        check("changes can follow one another before the first upload",
              [c.get(f"add/power/{i}", timeout=3) for i in range(3)], ["2", "3", "4"])
        for n in (a, b, c): n.crash()
    finally:
        bucket(write_delay_ms=0, reject_ltx=False)
    # None of these disks was online when the former key was retired.
    url = f"http://127.0.0.1:{S3_PORT}/{BUCKET}/some/where/fleet.json"
    with urllib.request.urlopen(url) as answer:
        record = json.load(answer)
    record["secret"] = os.urandom(32).hex()
    with urllib.request.urlopen(urllib.request.Request(url, json.dumps(record).encode(), method="PUT")): pass
    b = Node(2, b.data, peers=True)
    a = Node(1, a.data, peers=True)
    c = Node(3, c.data, peers=True)
    check("journals survive a simultaneous restart and key rotation", b.get("list/power"), "x,0,1,2")
    # The next owner has a new disk and was not a voter. Leave only the third
    # voter up, with an alarm as well as a row that the bucket never received.
    before = set(bucket()["owners"])
    check("one more object", a.get("add/remote/x"), "1")
    key, = set(bucket()["owners"]) - before
    check("three voters for the remote recovery", eventually(ready))
    # Other apps in the same bucket can have their own workflow alarms.
    wake = key.split("/cells/")[0] + "/wake/"
    bucket(reject_ltx=True)
    try:
        check("a change and an alarm on the voters", [a.get("add/remote/y", timeout=3),
              a.get("wake/remote/600000", timeout=3)], ["2", "set"])
        a.crash()
        b.crash()
        d = Node(4, peers=True)
        check("the surviving disk still has votes", any(Path(c.data, "replicas/peer-wal").rglob("*.ltx")))
        check("no hint in the bucket yet", not any(k.startswith(wake) for k in bucket()["keys"]))
    finally:
        bucket(reject_ltx=False, expire=[Path(n.data, "replicas/node").read_text() for n in (a, b)])
    check("a new owner recovers through the last voter", d.get("list/remote"), "x,y")
    check("the hint came back with the change", any(k.startswith(wake) for k in bucket()["keys"]))
    d.stop()
    c.stop()


def majority():
    if ENDPOINT: return
    before = set(bucket()["owners"])
    a, b, c, d, e = nodes = [Node(i, peers=True) for i in range(1, 6)]
    check("first change of five voters", a.get("add/five/x"), "1")
    key, = set(bucket()["owners"]) - before
    names = [Path(n.data, "replicas/node").read_text() for n in nodes]
    check("five voters enrolled", eventually(lambda: set(bucket()["owners"][key]["voters"].split(",")) == set(names)))
    # Leave exactly a majority. After the write, take two of those three away.
    d.signal(signal.SIGSTOP)
    e.signal(signal.SIGSTOP)
    try:
        bucket(reject_ltx=True)
        check("three of five can confirm without the bucket", a.get("add/five/y", timeout=3), "2")
        a.crash()
        b.crash()
        fresh = Node(6, peers=True)
        name = Path(fresh.data, "replicas/node").read_text()
        bucket(expire=names[:2], reject_ltx=False)
        thread, out = in_background(lambda: fresh.get("list/five"))
        check("a new node took over", eventually(lambda: bucket()["owners"][key]["node"] == name))
        thread.join(.6)
        check("one old disk and a new one cannot vouch for a majority of five", thread.is_alive())
    finally:
        bucket(reject_ltx=False)
        d.signal(signal.SIGCONT)
        e.signal(signal.SIGCONT)
    thread.join(10)
    check("three old disks recover the change", out, {"result": "x,y"})
    for node in (c, d, e, fresh): node.stop()


def spreading():
    if ENDPOINT: return
    a = Node(1)
    names = [f"spread{i}" for i in range(6)]
    before = set(bucket()["owners"])
    check("six objects on one node", [a.get(f"add/{k}/start") for k in names], ["1"] * len(names))
    owners = bucket()["owners"]
    keys = set(owners) - before
    first = Path(a.data, "replicas/node").read_text()
    check("one owner before the move", {owners[k]["node"] for k in keys}, {first})
    b = Node(2)
    second = Path(b.data, "replicas/node").read_text()
    stop = threading.Event()
    histories = {name: ["start"] for name in names}
    errors = []

    def drive(name):
        writes = histories[name]
        try:
            while not stop.is_set():
                i = len(writes)
                who = (a, b)[i % 2]
                answer = who.get(f"add/{name}/w{i}")
                if answer != str(i + 1): raise ValueError((name, i, answer))
                writes.append(f"w{i}")
                if who.get(f"count/{name}") != str(i + 1): raise ValueError((name, "read", i))
                time.sleep(.025)
        except Exception as e:
            errors.append(str(e))

    def balanced():
        now = bucket()["owners"]
        return sum(now[k]["node"] == second and now[k]["base"] == now[k]["epoch"] for k in keys) == 3

    threads = [threading.Thread(target=drive, args=(k,)) for k in names]
    for thread in threads: thread.start()
    try:
        check("three of six moved while both nodes served", eventually(balanced, 20))
        time.sleep(2)
        check("the split holds", balanced())
    finally:
        stop.set()
        for thread in threads: thread.join()
    check("no failed calls during the moves", errors, [])
    now = bucket()["owners"]
    check("one new epoch per move", sorted(now[k]["epoch"] - owners[k]["epoch"] for k in keys), [0, 0, 0, 1, 1, 1])
    check("both routes see every change in order",
          all(n.get(f"list/{k}") == ",".join(history) for k, history in histories.items() for n in (a, b)))
    a.stop()
    b.stop()


def hotspots():
    if ENDPOINT: return
    a, b = Node(1, prefix="hot"), Node(2, prefix="hot")
    hot = created(a, "north") | created(a, "south")
    cold = created(b, "east") | created(b, "west")
    check("two objects each before the traffic", len(hot) == len(cold) == 2 and holds(a, hot) and holds(b, cold))
    other = Path(b.data, "replicas/node").read_text()
    errors = []
    stop = threading.Event()

    def drive():
        try:
            while not stop.is_set():
                for name in ("north", "south"):
                    answer = a.get(f"count/{name}")
                    if answer != "1": raise ValueError((name, answer))
                time.sleep(.01)
        except Exception as e:
            errors.append(str(e))

    def split():
        now = bucket()["owners"]
        return sum(now[k]["node"] == other and now[k]["base"] == now[k]["epoch"] for k in hot) == 1

    thread = threading.Thread(target=drive)
    thread.start()
    try:
        check("equal counts still share the two busy objects", eventually(split, 15))
        time.sleep(4)
        now = bucket()["owners"]
        check("count balancing never sends the busy object back", split() and sorted(now[k]["epoch"] for k in hot) == [1, 2])
    finally:
        stop.set()
        thread.join()
    check("every call finished through the handoff", errors, [])
    check("both routes see the same writes", all(n.get(f"list/{k}") == "first" for n in (a, b) for k in ("north", "south")))
    a.stop()
    b.stop()


def connecting():
    """An object may go to another node, but not from under a client that is about to get its WebSocket."""
    if ENDPOINT: return
    a = Node(1)
    names = [f"connect{i}" for i in range(12)]
    before = bucket()["owners"].keys()
    for name in names: a.get(f"add/{name}/start")
    keys = bucket()["owners"].keys() - before
    first = Path(a.data, "replicas/node").read_text()
    b = Node(2)
    stop = threading.Event()
    errors, done = [], []

    def drive(name):
        try:
            while not stop.is_set():
                socket = Socket(a.port, f"/slowly/{name}")
                answer = socket.echo(b"hi")
                if not answer or not answer[1].startswith(b"hi "): errors.append(answer)
                socket.s.close()
                done.append(name)
                time.sleep(.6)
        except Exception as e:
            errors.append(repr(e))

    threads = [threading.Thread(target=drive, args=(name,)) for name in names]
    bucket(delay_ms=100)
    for thread in threads: thread.start()
    try:
        moved = lambda: sum(o["node"] != first for k, o in bucket()["owners"].items() if k in keys)
        check("objects move while clients connect to them", eventually(lambda: moved() >= 3, 90))
    finally:
        stop.set()
        for thread in threads: thread.join()
        bucket(delay_ms=0)
    check(f"every one of {len(done)} clients got its WebSocket", errors, [])
    a.stop()
    b.stop()


def hydration():
    if ENDPOINT: return
    a, b, c = Node(1), Node(2), Node(3)
    check("a large table", [a.get(f"fill/large/{i}") for i in range(48)], ["ok"] * 48)
    a.stop()
    before = bucket()
    total = sum(before["sizes"].values())
    check("more in the bucket than is fetched whole", total > 32 << 20)
    # Leave time for a write before the background copy finishes.
    bucket(range_delay_ms=12)
    check("an indexed read after a move", b.get("row/large/9000"), "row9000")
    first = bucket()["ltx"]
    read = first["bytes"] - before["ltx"]["bytes"]
    check(f"only ranges for the first read ({read} of {total} bytes)",
          first["ranges"] > before["ltx"]["ranges"] and first["whole"] == before["ltx"]["whole"]
          and 0 < read < total // 20)
    check("a write while pages are still missing", b.get("change/large/9000"), "changed")
    check("the write did not wait for the copy", bucket()["ltx"]["bytes"] - before["ltx"]["bytes"] < total)
    b.crash()
    whole_before = bucket()["ltx"]["whole"]
    bucket(range_delay_ms=0, range_fail=1, ignore_range=1)
    check("a second move keeps the write", c.get("row/large/9000"), "changed")
    check("a retry and a server that ignores Range", bucket()["ltx"]["whole"], whole_before + 1)
    # Read only the main file, without asking the pager for any of the missing pages.
    end = time.monotonic() + 15
    whole = False
    while time.monotonic() < end and not whole:
        time.sleep(0.1)
        for path in Path(c.data).glob("**/Thing/*.sqlite"):
            try:
                db = sqlite3.connect(path.as_uri() + "?immutable=1", uri=True)
                try:
                    whole = (db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
                             and db.execute("SELECT count(*) FROM pages").fetchone() == (12288,)
                             and db.execute("SELECT label FROM pages WHERE k=9000").fetchone() == ("changed",))
                finally:
                    db.close()
            except sqlite3.DatabaseError:
                pass
    check("the whole database arrives in the background", whole)
    # A database that is fetched whole must not make a query wait for its pages, however slow the bucket.
    check("a smaller table", [c.get(f"fill/small/{i}") for i in range(12)], ["ok"] * 12)
    check("the other end of the table", c.get("row/large/27"), "row27")
    c.stop()
    bucket(delay_ms=40)
    d = Node(4)
    check("reads all of it right after a move", d.get("total/small"), str(3072 * 3000))
    bucket(delay_ms=0)
    d.stop()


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
    check("6 MB transformed over RPC between nodes", b.get("transform/stream", data) == b"*" * len(data))
    check("session, callback and object stub between nodes", json.loads(b.get("session/stream")), [3, 10, ["one", "x,y", 2, 5], 5])

    stranger = socket.create_connection(("127.0.0.1", FIRST + 101), 5)
    stranger.recv(1000)
    head = json.dumps({"t": "join", "node": "someone", "key": "11" * 32, "proof": "00" * 32}).encode()
    stranger.sendall(struct.pack(">II", len(head) + 4, len(head)) + head)
    check("a node that does not know the secret is turned away", stranger.recv(1000), b"")

    if not ENDPOINT:
        tap_lock = threading.Lock()
        seen, tamper, ended = [], [False], []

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
                ended.append(src)
                for s in (src, dst):
                    try: s.shutdown(socket.SHUT_RDWR)
                    except OSError: pass
                src.close()

        def accept_tap(tap, port):
            while True:
                try: client, _ = tap.accept()
                except OSError: return
                try:
                    upstream = socket.create_connection(("127.0.0.1", port), 5)
                except OSError:
                    client.close()
                    continue
                threading.Thread(target=pipe, args=(client, upstream, True), daemon=True).start()
                threading.Thread(target=pipe, args=(upstream, client, False), daemon=True).start()

        # Either node may be the one that connects.
        taps = {port: socket.create_server(("127.0.0.1", 0)) for port in (FIRST + 101, FIRST + 105)}
        for port, tap in taps.items(): threading.Thread(target=accept_tap, args=(tap, port), daemon=True).start()
        bucket(rewrite={f"127.0.0.1:{port}": f"127.0.0.1:{tap.getsockname()[1]}" for port, tap in taps.items()})
        a.get("add/confidential/plain-secret-value")
        c_tap = Node(5)
        # Asked by both, it crosses the link wherever it is.
        ask = lambda: [node.get("list/confidential") for node in (a, c_tap)]
        got = ask()
        with tap_lock: post_greeting = b"".join(seen)
        check("frames between nodes carry no cleartext heads or bodies",
              got == ["plain-secret-value"] * 2 and len(post_greeting) > 0
              and b"plain-secret-value" not in post_greeting and b"confidential" not in post_greeting and b'"t":' not in post_greeting)
        before = len(ended)
        with tap_lock: tamper[0] = True
        # The changed frame may be a ping, and then these calls already have a fresh link.
        ask()
        dropped = eventually(lambda: len(ended) > before)
        with tap_lock: saw_tamper = tamper[0]
        check("a tampered frame drops the link and a fresh link recovers",
              [saw_tamper, dropped, ask()], [False, True, ["plain-secret-value"] * 2])
        c_tap.stop()
        bucket(rewrite={})
        for tap in taps.values(): tap.close()

    for i in range(5):
        keys = created(a, f"talk{i}")
        near, far = Socket(a.port, f"/fetch/talk{i}"), Socket(b.port, f"/fetch/talk{i}")
        if holds(a, keys): break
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
    for i in range(20):
        split = f"split{i}"
        keys = created(d, split)
        d.signal(signal.SIGSTOP)
        time.sleep(.1) # what it had sent to the bucket arrives
        if holds(d, keys): break
        d.signal(signal.SIGCONT)
    count, seconds = took(lambda: e.get(f"add/{split}/y"))
    check(f"a node that hangs is replaced ({seconds:.1f} s)", count, "2")
    thread, out = in_background(lambda: d.get(f"add/{split}/late", timeout=8))
    d.signal(signal.SIGCONT)
    thread.join()
    check("and cannot confirm a write when it wakes up", out["result"] not in ("2", "3"))
    check("it ends instead", d.process.wait(20) != 0)
    check("what counts is what the new one has", e.get(f"list/{split}"), "first,y")

    fleet = e.role("fleet")[0]
    root = sorted(os.listdir(f"/proc/{fleet}/root"))
    check("the process with the credentials does not see the app", "app" not in root and "data" in root)
    seen = "".join(open(f"/proc/{pid}/cmdline").read() for pid in e.processes())
    check("the secret is on no command line", S3_SECRET not in seen)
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
        "main": "src/main.js", "rules": [{"type": "Text", "globs": ["**/*.sql"]}, {"type": "Data", "globs": ["**/*.bin"]}],
        "vars": {"SECRET": "SECRET_DEFAULT"},
        "env": {
            "dev": {"vars": {"SECRET": "SECRET_OTHER"}},
            "prod": {
                "ai": {"binding": "AI"},
                "services": [{"binding": "AUTH", "service": "auth"}],
                "workflows": [{"binding": "JOBS", "name": "jobs", "class_name": "Later", "script_name": "auth"}],
                "durable_objects": {"bindings": [{"name": "THINGS", "class_name": "Thing"}]},
                "assets": {"directory": "./public"}, "vars": {"LABEL": "prod"},
                "define": {"BUILD": '"deployed"'}, "limits": {"cpu_ms": 50, "subrequests": 5},
            },
        },
    }))
    (app / "src/data.bin").write_bytes(bytes([0, 255, 42, 128]))
    (app / "src/query.sql").write_text("SELECT 42")
    (app / "public/deep").mkdir(parents=True)
    (app / "public/deep/index.html").write_text("a page")
    (app / "public/.assetsignore").write_text("*.tmp\n!keep.tmp\nartifacts/\n")
    (app / "public/_redirects").write_text("/alias /deep/index.html 200\n")
    (app / "public/_headers").write_text("/alias\n  X-Deploy: yes\n")
    (app / "public/keep.tmp").write_text("kept")
    for name in [".env.local", ".dev.vars.old", ".git/config", ".DS_Store", "deep/drop.tmp", "artifacts/build.js"]:
        path = app / "public" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("SECRET_ASSET_BYTES")
    (service / "wrangler.json").write_text('{"name":"auth"}')
    (service / "public").mkdir()
    (app / "src/main.js").write_text("""
import { DurableObject } from "cloudflare:workers";
import { version } from "./version.js";
import query from "./query.sql";
import data from "./data.bin";
// <Error> is part of the program, not an S3 error.
export class Thing extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.memory = 0;
        ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log(value TEXT)");
    }
    fetch(request) {
        if (request.headers.get("upgrade") === "websocket") {
            const pair = new WebSocketPair();
            this.ctx.acceptWebSocket(pair[1]);
            return new Response(null, { status: 101, webSocket: pair[0] });
        }
        return new Response(version);
    }
    webSocketMessage(ws, message) { ws.send(version + ":" + message); }
    write(value) {
        this.ctx.storage.sql.exec("INSERT INTO log VALUES (?)", value);
        this.memory++;
        return version;
    }
    async through([next, ...rest]) { return next ? await this.env.THINGS.getByName(next).through(rest) : version; }
    read() {
        return [version, this.memory, this.ctx.storage.sql.exec("SELECT value FROM log").toArray().map(r => r.value)];
    }
}
export default {
    async fetch(request, env) {
        const [, method, name, value] = new URL(request.url).pathname.split("/");
        if (method === "up") return new Response(version);
        if (method === "v1" || method === "v2") return new Response("main " + version);
        if (method === "environment") return new Response(env.LABEL + ":" + BUILD);
        if (method === "flow") {
            if (name === "create") return new Response((await env.JOBS.create({ id: "deploy" })).id);
            const job = await env.JOBS.get("deploy");
            if (name === "send") await job.sendEvent({ type: "next", payload: version });
            return Response.json(await env.AUTH.inspect(job));
        }
        if (method === "modules") return new Response(query + ":" + String(new Uint8Array(data)));
        const object = env.THINGS.getByName(name);
        if (method === "ws") return object.fetch(request);
        if (method === "through") return new Response(await object.through(value.split(",")));
        if (method === "read") return Response.json(await object.read());
        return new Response(version + await object.write(value) + await env.AUTH.version());
    }
};
""")
    base = f"http://127.0.0.1:{S3_PORT}"
    flags = ["--bucket", "s3://test/deploy", "--endpoint", base]
    env = dict(os.environ, AWS_ACCESS_KEY_ID="key", AWS_SECRET_ACCESS_KEY="secret")
    env["BLADE_AI_TOKEN"] = "SECRET_AI_TOKEN"
    blade = f"{ROOT}/bin/blade"

    def deploy(version, extra="", check_secrets=False):
        (app / "src/version.js").write_text(f'export const version = "{version}"; ' + extra)
        (app / "public/version.txt").write_text(f"file {version}")
        (service / "wrangler.json").write_text(json.dumps({
            "name": "auth", "main": "worker.js", "assets": {"directory": "public"},
            "env": {"prod": {"routes": ["/auth/*", f"/v{version}/*"]}},
        }))
        (service / "public/auth").mkdir(exist_ok=True)
        (service / "public/auth/file.txt").write_text(f"auth file {version}")
        (service / "worker.js").write_text('const version = "' + str(version) + '";\n' + """
import { WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
export class Later extends WorkflowEntrypoint {
    async run(event, step) {
        const first = await step.do("version", async () => version);
        const next = await step.waitForEvent("deploy", { type: "next" });
        return [first, next.payload, version];
    }
}
export default class extends WorkerEntrypoint {
    version() { return version; }
    fetch() { return new Response("auth " + version); }
    async inspect(instance) {
        if (this.env.JOBS || this.ctx.exports.Later) throw new Error("unbound workflow");
        if (Reflect.set(instance, "id", "other")) throw new Error("mutable workflow instance id");
        const state = await instance.status();
        return state.output ?? state.status;
    }
}
""")
        done = subprocess.run([blade, "deploy", app, "--env", "prod", "--service", service, *flags], env=env, capture_output=True, text=True, check=True, timeout=30)
        with urllib.request.urlopen(base + "/test/deploy/app.json") as answer:
            pointer = json.load(answer)
        sha = pointer["sha256"]
        with urllib.request.urlopen(base + f"/test/deploy/apps/{sha}.bundle") as answer:
            data = answer.read()
        assert pointer["format"] == 1 and pointer["services"] == 1 and sha == hashlib.sha256(data).hexdigest()
        if check_secrets:
            check("deploy includes the AI declaration without the token", b'"ai":{"binding":"AI"}' in data.replace(b" ", b"") and b"SECRET_AI_TOKEN" not in data)
            check("deploy lists uploaded files and excludes secrets",
                  "src/main.js" in done.stderr and "wrangler.jsonc" in done.stderr
                  and ".env" not in done.stderr and ".dev.vars" not in done.stderr and ".git" not in done.stderr
                  and b"SECRET_OTHER" not in data and b"SECRET_DEFAULT" not in data
                  and b"SECRET_ENV_VALUE" not in data and b"SECRET_DEV_VARS" not in data
                  and b"SECRET_GIT" not in data and b"SECRET_NODE_MODULES" not in data
                  and b"SECRET_ASSET_BYTES" not in data and b"public/keep.tmp" in data
                  and "drop.tmp" not in done.stderr and "artifacts/build.js" not in done.stderr)
        return sha

    (app / ".env").write_text('export default { fetch() { return new Response("SECRET_ENV_VALUE"); } };')
    (app / ".dev.vars").write_text("TOKEN=SECRET_DEV_VARS\n")
    (app / ".git").mkdir()
    (app / ".git/config").write_text("SECRET_GIT\n")
    (app / "node_modules/unused").mkdir(parents=True)
    (app / "node_modules/unused/index.js").write_text("SECRET_NODE_MODULES\n")
    empty = subprocess.run([blade, "serve", *flags, "--data", f"{work}/empty", "--port", "0"],
                           env=env, capture_output=True, timeout=30)
    check("an empty bucket needs an app", empty.returncode == 1 and b"app.json" in empty.stderr)
    # Invalid input must not even probe the bucket.
    (service / "worker.js").write_text("export default {};")
    orig_config = (app / "wrangler.jsonc").read_text()
    for name, cfg, reason in [
        ("missing environment", "{}", b'no environment named "prod"'),
        ("unknown limit", '{"env":{"prod":{"limits":{"memory":1}}}}', b"limits.memory"),
        ("invalid limit", '{"env":{"prod":{"limits":{"cpu_ms":0}}}}', b"limits.cpu_ms"),
        ("invalid define", '{"env":{"prod":{"define":{"X":1}}}}', b"define.X"),
    ]:
        (app / "wrangler.jsonc").write_text(cfg)
        before = bucket()["requests"]
        refused = subprocess.run([blade, "deploy", app, "--env", "prod", *flags], env=env, capture_output=True, timeout=30)
        check("deploy refuses " + name + " before touching S3",
              refused.returncode == 1 and reason in refused.stderr and bucket()["requests"] == before)
    (app / "wrangler.jsonc").write_text('{"main":".env"}')
    before = bucket()["requests"]
    secret_cfg = subprocess.run([blade, "deploy", app, *flags], env=env, capture_output=True, timeout=30)
    check("deploy refuses .env before touching S3", secret_cfg.returncode == 1 and b"Refusing to deploy .env" in secret_cfg.stderr and bucket()["requests"] == before)
    (app / "wrangler.jsonc").write_text(orig_config)
    (app / "src/version.js").symlink_to("/etc/hosts")
    before = bucket()["requests"]
    bad = subprocess.run([blade, "deploy", app, "--env", "prod", "--service", service, *flags], env=env, capture_output=True, timeout=30)
    check("deploy refuses a link before touching S3", bad.returncode == 1 and b"regular file" in bad.stderr and bucket()["requests"] == before)
    (app / "src/version.js").unlink()
    redirects = app / "public/_redirects"
    good = redirects.read_text()
    redirects.write_text("/external https://example.com 200\n")
    (app / "src/version.js").write_text('export const version = "1";')
    bad = subprocess.run([blade, "deploy", app, "--env", "prod", "--service", service, *flags], env=env, capture_output=True, timeout=30)
    check("deploy refuses an external rewrite before touching S3",
          bad.returncode == 1 and b"_redirects:1:" in bad.stderr and bucket()["requests"] == before)
    redirects.write_text(good)
    local = Node(8, prefix="deploy", cells=1)
    check("with no deployment the local app runs", local.get("up"), "up")
    first = deploy(1, check_secrets=True)
    end = time.monotonic() + 15
    while time.monotonic() < end and local.get("up") == "up": time.sleep(0.1)
    check("the first deploy replaces the local app", local.get("up"), "1")
    check("the bucket runs the selected environment and defines", local.get("environment"), "prod:deployed")
    check("deploy preserves text and binary module bytes", local.get("modules"), "SELECT 42:0,255,42,128")
    check("and brings its files", [local.get("version.txt"), local.get("deep/")], ["file 1", "a page"])
    with urllib.request.urlopen(f"http://127.0.0.1:{local.port}/alias", timeout=10) as answer:
        check("deployed rewrite and headers", (answer.read(), answer.headers.get("X-Deploy")), (b"a page", "yes"))
    check("deployed ignore exception", local.get("keep.tmp"), "kept")
    local.stop()
    check("deploying the same files gives the same digest", deploy(1), first)
    nodes = [Node(i, app=None, prefix="deploy") for i in [6, 7]]
    check("both nodes route to the deployed service", [n.get("v1/user") for n in nodes], ["auth 1"] * 2)
    check("with its own file", [n.get("auth/file.txt") for n in nodes], ["auth file 1"] * 2)
    check("both nodes boot from the bucket", [n.get("up") for n in nodes], ["1", "1"])
    check("with the files", [n.get("version.txt") for n in nodes], ["file 1", "file 1"])
    check("a workflow bound across scripts", nodes[0].get("flow/create"), "deploy")
    check("a delegated instance on the other node", eventually(lambda: nodes[1].get("flow/status") == '"waiting"'))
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

    def through(i):
        """Each call needs objects of both cells and both nodes, which are all being replaced."""
        try:
            names = [f"through{(i + k) % 7}" for k in range(5)]
            while not stop.is_set():
                result = nodes[i % 2].get(f"through/{names[0]}/{','.join(names[1:])}", timeout=15)
                if result not in ("1", "2"): errors.append(result)
        except Exception as e:
            errors.append(str(e))

    threads = [threading.Thread(target=client, args=(i,)) for i in range(4)] + [threading.Thread(target=through, args=(i,)) for i in range(4)]
    for thread in threads: thread.start()
    ws = Socket(nodes[0].port, "/ws/socket")
    check("websocket open before deploy", ws.echo(b"hi"), (1, b"1:hi"))
    try:
        time.sleep(0.2)
        second = deploy(2)
        end = time.monotonic() + 30
        while time.monotonic() < end:
            if all(not Path(n.data, "replicas/apps", first).exists() for n in nodes): break
            time.sleep(0.1)
        check("no cell had to be ended", "did not drain" not in Path(work, "log").read_text())
        check("both nodes finished rolling and retired v1", all(
            not Path(n.data, "replicas/apps", first).exists() and
            Path(n.data, "replicas/apps/current").read_text() == second + " 1" for n in nodes))
    finally:
        stop.set()
        for thread in threads: thread.join()
    check("both nodes take the new route", [n.get("v2/user") for n in nodes], ["auth 2"] * 2)
    check("the retired route falls back to the app", [n.get("v1/user") for n in nodes], ["main 2"] * 2)
    check("and the new service file", [n.get("auth/file.txt") for n in nodes], ["auth file 2"] * 2)
    ws_code = ws.receive()
    check("websocket closes with 1012 during deploy", (ws_code[0], ws_code[1][:2]), (8, b"\x03\xf4"))
    check(f"{len(writes)} concurrent calls through the change", (errors, len(writes) > 4), ([], True))
    check("all writes occur once", sorted(json.loads(nodes[0].get("read/hot"))[2]), sorted(writes))
    check("v2 has the old rows but no v1 memory", json.loads(nodes[1].get("read/cold")), ["2", 0, ["old"]])
    check("every Worker, object and service runs v2", [n.get("write/new/x") for n in nodes for _ in range(4)], ["222"] * 8)

    nodes[1].get("flow/send")
    check("a hibernated workflow replays v1 results with the deployed v2 code",
          eventually(lambda: nodes[0].get("flow/status") == '["1","2","2"]'))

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

    with urllib.request.urlopen(base + f"/test/deploy/apps/{second}.bundle") as answer:
        full_bundle = answer.read()
    trunc_sha = hashlib.sha256(full_bundle[:len(full_bundle) // 2]).hexdigest()
    for key, body in [(f"apps/{trunc_sha}.bundle", full_bundle[:len(full_bundle) // 2]),
                      ("app.json", json.dumps({"format": 1, "sha256": trunc_sha, "services": 1}).encode())]:
        with urllib.request.urlopen(urllib.request.Request(base + "/test/deploy/" + key, body, method="PUT")): pass
    trunc_before = Path(work, "log").read_text().count("Bad app bundle")
    end = time.monotonic() + 10
    while time.monotonic() < end and Path(work, "log").read_text().count("Bad app bundle") < trunc_before + 2: time.sleep(0.1)
    check("a truncated bundle with matching digest is refused",
          Path(work, "log").read_text().count("Bad app bundle") >= trunc_before + 2 and all(
              set(n.role("cell")) == old and Path(n.data, "replicas/apps/current").read_text() == second + " 1"
              for n, old in zip(nodes, before)))

    race_flags = ["--bucket", "s3://test/race", "--endpoint", base]
    race_apps = []
    for tag in ("a", "b"):
        r = Path(work) / f"race-{tag}"
        r.mkdir()
        (r / "wrangler.json").write_text('{"main":"worker.js"}')
        (r / "worker.js").write_text(f'export default {{ fetch() {{ return new Response("{tag}"); }} }};')
        race_apps.append(r)
    race_errs = []
    def race_deploy(r):
        try: subprocess.run([blade, "deploy", r, *race_flags], env=env, capture_output=True, check=True, timeout=30)
        except Exception as e: race_errs.append(str(e))
    rt = [threading.Thread(target=race_deploy, args=(r,)) for r in race_apps]
    for t in rt: t.start()
    for t in rt: t.join()
    with urllib.request.urlopen(base + "/test/race/app.json") as answer:
        race_ptr = json.load(answer)
    with urllib.request.urlopen(base + f"/test/race/apps/{race_ptr['sha256']}.bundle") as answer:
        race_data = answer.read()
    check("two concurrent deploys leave a valid bundle",
          race_errs == [] and hashlib.sha256(race_data).hexdigest() == race_ptr["sha256"])

    # Restore app.json to v2 before testing rollback of v3.
    with urllib.request.urlopen(urllib.request.Request(
            base + "/test/deploy/app.json",
            json.dumps({"format": 1, "sha256": second, "services": 1}).encode(), method="PUT")): pass
    deploy(3, 'throw new Error("broken deployment");')
    end = time.monotonic() + 20
    while time.monotonic() < end:
        if Path(work, "log").read_text().count("Keeping the previous app") >= 2: break
        time.sleep(0.1)
    check("a bad app rolls back", all(n.get("write/new/x") == "222" for n in nodes)
          and all(len(old & set(n.role("cell"))) == 1 for old, n in zip(before, nodes)))
    for n in nodes: n.stop()


def class_migrations():
    app, service = Path(work, "move"), Path(work, "source")
    app.mkdir()
    service.mkdir()
    template = Path(ROOT, "tests/migrations/worker.js").read_text()
    base = f"http://127.0.0.1:{S3_PORT}"
    env = dict(os.environ, AWS_ACCESS_KEY_ID="key", AWS_SECRET_ACCESS_KEY=S3_SECRET)
    cmd = [f"{ROOT}/bin/blade", "deploy", app, "--service", service, "--bucket", "s3://test/move", "--endpoint", base]
    source = [{"tag": "one", "new_sqlite_classes": ["Room"]}]
    target = []

    def prepare(version, cls, remote):
        binding = {"name": "ROOMS", "class_name": cls}
        if remote: binding["script_name"] = "svc"
        config = {"migrations": target, "vars": {"VERSION": version}}
        if cls: config["durable_objects"] = {"bindings": [binding]}
        (app / "wrangler.json").write_text(json.dumps(config))
        (service / "wrangler.json").write_text(json.dumps({"name": "svc", "migrations": source}))
        worker = template.replace("Room", cls or "Unused")
        (app / "worker.js").write_text(worker[worker.index("export default"):] if remote else worker)
        (service / "worker.js").write_text(worker if remote else "export default {};")

    def deploy(ok=True):
        result = subprocess.run(cmd, env=env, capture_output=True, timeout=40)
        if ok and result.returncode: raise RuntimeError(result.stderr.decode())
        return result

    def record(name):
        with urllib.request.urlopen(f"{base}/test/move/{name}.json") as response:
            return json.load(response)

    def running(version):
        try: return all(node.get("up", timeout=2) == version for node in nodes)
        except OSError: return False

    prepare("one", "Room", True)
    deploy()
    nodes = [Node(i, prefix="move", app=None, cells=1, peers=True) for i in [6, 7]]
    a, b = nodes
    saved = json.loads(a.get("write"))
    check("the service wrote SQL, KV, an alarm and live memory", saved[1:3] == ["sql", "kv"] and saved[3] > 0 and saved[4] == 1)
    saved[4] = 0
    source.append({"tag": "two", "renamed_classes": [{"from": "Room", "to": "Hall"}]})
    prepare("two", "Hall", True)
    # Kill the writer before its first ledger write. A replacement must still be able
    # to reopen the previous app when the destination turns out to be occupied.
    prior = record("app")
    occupied = f"{base}/test/move/cells/Hall/taken"
    with urllib.request.urlopen(urllib.request.Request(occupied, b"existing", method="PUT")): pass
    a.signal(signal.SIGSTOP)
    try:
        writer = subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            check("the writer fenced the fleet before checking destinations", eventually(lambda: "migrating" in record("app")))
        finally:
            writer.kill()
            writer.wait()
        expired = record("app")
        expired["until"] = 0
        with urllib.request.urlopen(urllib.request.Request(
                f"{base}/test/move/app.json", json.dumps(expired).encode(), method="PUT")): pass
    finally:
        a.signal(signal.SIGCONT)
    conflict = deploy(False)
    def safe_read(node):
        try: return json.loads(node.get("read", timeout=4))[:4] == saved[:4]
        except OSError: return False
    with urllib.request.urlopen(occupied) as response:
        check("a conflicting rename after a crash reopens the old app and keeps both classes",
              conflict.returncode == 1 and b"destination already has data" in conflict.stderr and response.read() == b"existing"
              and eventually(lambda: record("app") == prior, 20) and record("migrations")["tags"] == ["one"]
              and eventually(lambda: running("one"), 30)
              and eventually(lambda: safe_read(b), 20))
    with urllib.request.urlopen(urllib.request.Request(occupied, method="DELETE")): pass
    key, = [k for k in bucket()["owners"] if k.startswith("move/cells/Room/")]
    voters = {Path(n.data, "replicas/node").read_text() for n in nodes}
    check("both disks can confirm before the rename", eventually(
        lambda: set(bucket()["owners"].get(key, {}).get("voters", "").split(",")) == voters, 30))
    rejected = bucket()["requests"].get("rejected", 0)
    bucket(reject_ltx=True)
    try:
        saved[2] = "on peers"
        change = json.loads(a.get("change", timeout=4))
        check("both disks confirm a change while the bucket refuses it", change[:4] == saved[:4]
              and eventually(lambda: bucket()["requests"].get("rejected", 0) > rejected))
        thread, result = in_background(deploy)
        check("a migration closes admission", eventually(lambda: "migrating" in record("app")))
        rival = deploy(False)
    finally:
        bucket(reject_ltx=False)
    thread.join(40)
    check("only the holder of the deployment fence moves objects",
          getattr(result.get("result"), "returncode", 1) == 0 and (rival.returncode == 0 or b"migration is in progress" in rival.stderr))
    check("both nodes rejoin after the rename", eventually(lambda: running("two"), 20))
    check("a peer reads the same named id, SQL, KV and alarm with a fresh heap", json.loads(b.get("read")), saved)
    keys = [k for k in bucket()["keys"] if k.startswith("move/")]
    check("the wake hint moved with the LTX files",
          any("/cells/Hall/" in k and k.endswith(".ltx") for k in keys)
          and any("/wake/" in k and "-Hall-" in k for k in keys)
          and not any("/cells/Room/" in k or "-Room-" in k for k in keys))
    deploy()
    check("repeating the deploy preserves the data", json.loads(a.get("read")), saved)
    target.append({"tag": "three", "transferred_classes": [{"from": "Hall", "from_script": "svc", "to": "Hall"}]})
    prepare("three", "Hall", False)
    deploy()
    check("the main Worker owns the service's class", eventually(lambda: running("three"), 20))
    check("a same-name transfer keeps its data", json.loads(a.get("read")), saved)
    source[0]["tag"] = "changed"
    prepare("bad", "Hall", False)
    bad = deploy(False)
    check("mutating an applied tag leaves the deployment alone",
          bad.returncode == 1 and b"migrations.json" in bad.stderr and running("three"))
    source[0]["tag"] = "one"
    for node in nodes: node.stop()
    prior = record("app")
    target.append({"tag": "four", "renamed_classes": [{"from": "Hall", "to": "Meeting"}]})
    prepare("four", "Meeting", False)
    bucket(reject_wake=True)
    try:
        broken = deploy(False)
    finally:
        bucket(reject_wake=False)
    keys = bucket()["keys"]
    check("an interrupted move leaves the tag pending after copying the database",
          broken.returncode == 1 and "pending" in record("migrations") and "migrating" in record("app")
          and any(k.startswith("move/cells/Meeting/") and k.endswith(".ltx") for k in keys)
          and any(k.startswith("move/wake/") and "-Hall-" in k for k in keys))
    deploy()
    nodes = [Node(i, prefix="move", app=None, cells=1, peers=True) for i in [6, 7]]
    check("the interrupted move resumes with the same id and alarm", json.loads(nodes[0].get("read")), saved)
    resumed = record("app")
    check("the resumed writer kept the rollback bundle", resumed["previous"], prior["sha256"])
    target.append({"tag": "five", "deleted_classes": ["Meeting"]})
    prepare("five", "", False)
    deploy()
    check("the app runs after dropping the class", eventually(lambda: running("five"), 20))
    check("no deleted objects or alarms remain", not any(
        k.startswith("move/") and ("/cells/Meeting/" in k or "-Meeting-" in k or "-Hall-" in k) for k in bucket()["keys"]))
    check("the shared ledger records each step once", record("migrations")["tags"], ["one", "two", "three", "four", "five"])
    for node in nodes: node.stop()


def artifacts():
    base = f"http://127.0.0.1:{S3_PORT}"
    prefix = "collect/"
    app = Path(work, "collect")
    app.mkdir()
    (app / "wrangler.json").write_text(json.dumps({"main": "worker.js", "migrations": [
        {"tag": "one", "new_sqlite_classes": ["Old"]}, {"tag": "two", "deleted_classes": ["Old"]},
    ]}))

    def put(key, body):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        with urllib.request.urlopen(urllib.request.Request(base + "/test/" + prefix + key, data, method="PUT")): pass

    def deploy(version):
        (app / "worker.js").write_text(f'export default {{ fetch() {{ return new Response("{version}"); }} }};')
        subprocess.run([f"{ROOT}/bin/blade", "deploy", app, "--bucket", "s3://test/collect", "--endpoint", base],
                       env={**os.environ, "AWS_ACCESS_KEY_ID": "key", "AWS_SECRET_ACCESS_KEY": S3_SECRET},
                       check=True, capture_output=True, timeout=30)
        with urllib.request.urlopen(base + "/test/collect/app.json") as answer: return json.load(answer)

    old, active, recent, rollback, current = [deploy(i)["sha256"] for i in range(5)]
    check("redeploying the same app preserves rollback", deploy(4)["previous"], rollback)
    with urllib.request.urlopen(base + "/test/collect/migrations.json") as answer: history = answer.read()
    absent, voter, leased, fresh, owner = [c * 32 for c in "abfcd"]
    for name in (absent, voter, leased, fresh): put("drained/" + name, b"")
    put(f"nodes/{leased}.json", {"node": leased, "address": "127.0.0.1:1", "app": active,
                                "expires_ms": int(time.time() * 1000) + 60_000})
    for i in range(3):
        put(f"cells/Thing/{i:064x}/own.json", {"node": owner, "epoch": 2, "base": 1,
                                             "voters": f"{owner},{voter}" if i == 2 else ""})
    put("apps/other.bundle", b"unrelated")
    bundle = lambda sha: prefix + f"apps/{sha}.bundle"
    marker = lambda name: prefix + "drained/" + name
    keep = {bundle(s) for s in (active, recent, rollback, current)} | {marker(n) for n in (voter, leased, fresh)}
    keep.update(prefix + key for key in ("apps/other.bundle", "migrations.json", "retired/Old"))
    remove = {bundle(old), marker(absent)}
    bucket(age=sorted((keep | remove) - {bundle(recent), marker(fresh)}), page_size=2)
    try:
        node = Node(1, prefix="collect", app=None)
        check("old bundle and unreferenced receipt disappear", eventually(lambda: remove.isdisjoint(bucket()["keys"]), 15))
        check("the current, rollback, live and recent files survive a paginated sweep", keep.issubset(bucket()["keys"]))
        with urllib.request.urlopen(base + "/test/collect/migrations.json") as answer:
            check("collection leaves the migration journal unchanged", answer.read(), history)
        check("the current app still runs", node.get("up"), "4")
        node.stop()
    finally:
        bucket(page_size=1000)


def deployed_tails():
    fixture = Path(ROOT) / "tests/services/tails"
    subprocess.run([f"{ROOT}/bin/blade", "deploy", fixture / "observer", "--service", fixture / "producer",
                    "--bucket", "s3://test/tails", "--endpoint", f"http://127.0.0.1:{S3_PORT}"],
                   env=dict(os.environ, AWS_ACCESS_KEY_ID="key", AWS_SECRET_ACCESS_KEY="secret"),
                   check=True, capture_output=True, timeout=30)
    nodes = [Node(i, app=None, prefix="tails", cells=1) for i in [6, 7]]
    for node in nodes:
        check("deployed producer replies", node.get("ok"), "ok")
        check("deployed observer receives the trace", eventually(lambda: any(
            t["scriptName"] == "producer" and t["outcome"] == "ok" and t["logs"][-1]["message"] == ["done", "ok"]
            for t in json.loads(node.get("reports"))["traces"])))
    for node in nodes: node.stop()


def ipv6():
    probe = subprocess.run(["node", f"{ROOT}/tests/ipv6.mjs", "--probe"])
    if probe.returncode == 77: return
    probe.check_returncode()
    a, b = [Node(n, prefix="ipv6", advertise="[::1]") for n in (1, 2)]
    check("IPv6 owner writes", a.get("add/ipv6/one"), "1")
    check("IPv6 peer forwards a write", b.get("add/ipv6/two"), "2")
    check("IPv6 owner sees both writes", a.get("list/ipv6"), "one,two")
    for n in (a, b): n.stop()


def secreted():
    secrets = f"{work}/secrets.env"
    with open(secrets, "w") as f:
        f.write("TOKEN=fleet-secret-value\n")
    a, b = (Node(i, prefix="secrets", secrets=secrets) for i in [1, 2])
    [a.get("add/sleeper/x") for _ in range(3)]
    time.sleep(12)
    a.stop()
    memory, seconds = took(lambda: b.get("remember/sleeper"))
    check(f"an object of an app with secrets moves with its memory ({seconds:.1f} s)", (memory, seconds < 15), ("3", True))
    b.stop()


def everything():
    if not ENDPOINT:
        ipv6()
        deployments()
        artifacts()
        deployed_tails()
        class_migrations()
    bookmarks()
    clean_hibernation()
    frozen_reads()
    bucket_blip()
    rotation()
    quorum()
    majority()
    spreading()
    hotspots()
    connecting()
    hydration()
    outages(merging(restarts(together())))
    secreted()
    return not failed


run(everything)
