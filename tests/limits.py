#!/usr/bin/env python3
"""Tests the limits that an app cannot cross: lifecycle signals, die-with-parent, disk quotas,
and per-turn SQL/regex interruption. Usage: limits.py [BLADE] [PORT]"""
import json, os, shutil, signal, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BLADE = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else f"{ROOT}/bin/blade")
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8901
bad = 0


def check(name, ok, why=""):
    global bad
    print(f"ok    limits: {name}" if ok else f"FAIL  limits: {name}\n      {why}")
    bad += not ok


def wait_up(proc, url, timeout=10.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if proc.poll() is not None:
            return False
        try:
            urllib.request.urlopen(url, timeout=2).read()
            return True
        except OSError:
            time.sleep(0.05)
    return False


def get(path, timeout=15):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}{path}", timeout=timeout) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def child_pids(root_pid, role):
    """Finds descendant PIDs running `blade ROLE`."""
    pids = []
    children = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat") as f:
                parts = f.read().split(") ", 1)[1].split()
            ppid = int(parts[1])
            children.setdefault(ppid, []).append(int(entry))
        except OSError:
            pass
    stack = [root_pid]
    seen = set()
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        try:
            with open(f"/proc/{cur}/cmdline", "rb") as f:
                cmd = f.read().split(b"\0")
            if len(cmd) >= 2 and cmd[0].endswith(b"blade") and cmd[1] == role.encode():
                pids.append(cur)
        except OSError:
            pass
        stack.extend(children.get(cur, []))
    return pids


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def stop_clean(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def test_signals_and_die_with_parent(work):
    app = f"{ROOT}/examples/counter"
    data = os.path.join(work, "sig-data")
    log = os.path.join(work, "sig.log")

    def start(cells=2):
        f = open(log, "ab")
        p = subprocess.Popen(
            [BLADE, "serve", app, "--port", str(PORT), "--data", data, "--cells", str(cells)],
            stdout=subprocess.DEVNULL, stderr=f, start_new_session=True,
        )
        f.close()
        if not wait_up(p, f"http://127.0.0.1:{PORT}/"):
            stop_clean(p)
            raise RuntimeError("blade did not start")
        return p

    # 1. SIGTERM lets healthy objects hibernate and wake with memory intact.
    p = start(cells=1)
    try:
        get("/increment")
        get("/increment")
        p.send_signal(signal.SIGTERM)
        rc = p.wait(timeout=15)
        check("SIGTERM exits cleanly", rc == 0, f"rc={rc}")
    finally:
        stop_clean(p)

    p = start(cells=1)
    try:
        _, body = get("/stats")
        stats = json.loads(body)
        check("SIGTERM hibernates object memory", stats == {"stored": 2, "inMemory": 2, "alarms": 0}, stats)
    finally:
        stop_clean(p)

    # 2. Ctrl-C, which a terminal sends to every process in the jails and around them as well.
    p = start(cells=1)
    try:
        get("/increment")
        os.killpg(p.pid, signal.SIGINT)
        rc = p.wait(timeout=15)
        check("SIGINT exits cleanly", rc == 0, f"rc={rc}")
    finally:
        stop_clean(p)

    p = start(cells=1)
    try:
        _, body = get("/stats")
        stats = json.loads(body)
        check("SIGINT hibernates object memory", stats == {"stored": 3, "inMemory": 3, "alarms": 0}, stats)
    finally:
        stop_clean(p)

    # 3. SIGTERM with a SIGSTOPed cell waits a bounded time, kills it, and leaves no lock behind.
    p = start(cells=2)
    cells = child_pids(p.pid, "cell")
    check("started 2 cells for SIGSTOP+SIGTERM test", len(cells) == 2, cells)
    stuck = cells[0]
    os.kill(stuck, signal.SIGSTOP)
    t0 = time.monotonic()
    p.send_signal(signal.SIGTERM)
    rc = p.wait(timeout=20)
    elapsed = time.monotonic() - t0
    time.sleep(0.2)
    check("SIGTERM ends a SIGSTOPed cell within bounded time",
          rc == 0 and not alive(stuck) and elapsed < 16.0,
          f"rc={rc} alive={alive(stuck)} elapsed={elapsed:.2f}s")

    # 4. SIGKILL on blade with a SIGSTOPed cell kills the stopped cell immediately via die-with-parent.
    p = start(cells=2)
    cells = child_pids(p.pid, "cell")
    stuck = cells[0]
    os.kill(stuck, signal.SIGSTOP)
    p.kill()
    p.wait(timeout=5)
    deadline = time.monotonic() + 2.0
    while alive(stuck) and time.monotonic() < deadline:
        time.sleep(0.05)
    check("SIGKILL kills a SIGSTOPed cell too", not alive(stuck), f"pid {stuck} still alive")
    p = start(cells=2)
    try:
        _, body = get("/stats")
        stats = json.loads(body)
        check("next start succeeds after SIGKILL with stopped cell", stats["stored"] == 3, stats)
    finally:
        stop_clean(p)


def test_disk_limits(work):
    app = os.path.join(work, "disk-app")
    os.makedirs(app)
    with open(os.path.join(app, "wrangler.json"), "w") as f:
        json.dump({
            "main": "worker.js",
            "durable_objects": {"bindings": [{"name": "BOX", "class_name": "Box"}]},
            "r2_buckets": [{"binding": "FILES", "bucket_name": "files"}],
        }, f)
    with open(os.path.join(app, "worker.js"), "w") as f:
        f.write("""import { DurableObject } from "cloudflare:workers";
export class Box extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.mem = 0;
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, body TEXT)");
  }
  async fetch(req) {
    const u = new URL(req.url);
    const act = u.pathname.slice(1);
    const size = Number(u.searchParams.get("size") ?? "0");
    if (act === "sql-put") {
      try {
        this.ctx.storage.sql.exec("INSERT INTO items(body) VALUES (?)", "x".repeat(size));
        this.mem++;
        return new Response("ok:" + this.mem);
      } catch (e) { return new Response("err:" + e.message); }
    }
    if (act === "sql-blob") {
      try {
        this.ctx.storage.sql.exec("INSERT INTO items(body) VALUES (zeroblob(?))", size);
        return new Response("ok");
      } catch (e) { return new Response("err:" + e.message); }
    }
    if (act === "keep") {
      this.kept = new Uint8Array(size).fill(7);
      return new Response("ok");
    }
    if (act === "sql-count") {
      const c = this.ctx.storage.sql.exec("SELECT count(*) AS c FROM items").one().c;
      return Response.json({ count: c, mem: this.mem });
    }
    if (act === "sql-clear") {
      this.ctx.storage.sql.exec("DELETE FROM items");
      return new Response("cleared");
    }
    if (act === "kv-put") {
      try {
        this.ctx.storage.kv.put("big-" + u.searchParams.get("k"), "y".repeat(size));
        return new Response("ok");
      } catch (e) { return new Response("err:" + e.message); }
    }
    if (act === "kv-get") {
      const v = this.ctx.storage.kv.get("big-" + u.searchParams.get("k"));
      return new Response(v ? String(v.length) : "missing");
    }
    if (act === "kv-del") {
      this.ctx.storage.kv.delete("big-" + u.searchParams.get("k"));
      return new Response("deleted");
    }
    return new Response("?");
  }
}
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/r2-put") {
      try {
        await env.FILES.put(u.searchParams.get("k"), "z".repeat(Number(u.searchParams.get("size") ?? "0")));
        return new Response("ok");
      } catch (e) { return new Response("err:" + e.message); }
    }
    const name = u.searchParams.get("obj") ?? "one";
    try {
      return await env.BOX.getByName(name).fetch(req);
    } catch (e) {
      return new Response("err:" + e.message);
    }
  }
};
""")
    data = os.path.join(work, "disk-data")
    # 128 KiB per object, 1 MiB total app limit.
    p = subprocess.Popen(
        [BLADE, "serve", app, "--port", str(PORT), "--data", data, "--cells", "1",
         "--max-object-bytes", "131072", "--max-data-bytes", "1048576"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        assert wait_up(p, f"http://127.0.0.1:{PORT}/sql-count")
        # Fill object "sql" via SQL inserts.
        results = [get("/sql-put?obj=sql&size=40000")[1] for _ in range(5)]
        check("SQL inserts stop with SQLITE_FULL",
              any(r.startswith("ok:") for r in results) and any("SQLITE_FULL" in r for r in results),
              results)
        # Reads still work on the full object.
        _, count_body = get("/sql-count?obj=sql")
        c = json.loads(count_body)
        check("reads work on a full object", c["count"] >= 1 and c["mem"] == c["count"], c)
        # KV put also fails with SQLITE_FULL on the full object.
        _, kv_err = get("/kv-put?obj=sql&k=1&size=40000")
        check("kv.put fails with SQLITE_FULL on a full object", "SQLITE_FULL" in kv_err, kv_err)
        # Hibernation works on a full object (SIGTERM -> restart -> memory intact).
        p.send_signal(signal.SIGTERM)
        rc = p.wait(timeout=15)
        check("full object hibernates cleanly on SIGTERM", rc == 0, f"rc={rc}")
    finally:
        stop_clean(p)

    p = subprocess.Popen(
        [BLADE, "serve", app, "--port", str(PORT), "--data", data, "--cells", "1",
         "--max-object-bytes", "131072", "--max-data-bytes", "1048576"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        assert wait_up(p, f"http://127.0.0.1:{PORT}/sql-count")
        _, count_body = get("/sql-count?obj=sql")
        c2 = json.loads(count_body)
        check("full object wakes with memory after hibernation", c2 == c, f"got {c2}, want {c}")
        # Delete frees space so writes succeed again.
        get("/sql-clear?obj=sql")
        _, after_del = get("/sql-put?obj=sql&size=1000")
        check("deletes work on a full object and allow new writes", after_del.startswith("ok:"), after_del)
        # R2 put fails with SQLITE_FULL when exceeding the per-object limit.
        r2_results = [get(f"/r2-put?k=f{i}&size=60000")[1] for i in range(4)]
        check("R2 put stops with SQLITE_FULL", any("SQLITE_FULL" in r for r in r2_results), r2_results)
        # Many objects together hit the whole-app limit (1 MiB) even when each is below 128 KiB.
        seen = []
        app_full = False
        for i in range(25):
            _, r = get(f"/sql-put?obj=m{i}&size=80000")
            seen.append((i, r))
            if "SQLITE_FULL" in r:
                app_full = True
                break
        check("many objects hit --max-data-bytes with SQLITE_FULL", app_full, seen[:15])
    finally:
        stop_clean(p)

    # The whole app may have 2 MiB, and one object as much as it wants of them.
    shutil.rmtree(data)
    p = subprocess.Popen(
        [BLADE, "serve", app, "--port", str(PORT), "--data", data, "--cells", "1", "--max-data-bytes", "2097152"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        assert wait_up(p, f"http://127.0.0.1:{PORT}/sql-count")
        big = [get(f"/sql-blob?obj=big{i}&size=40000000")[1] for i in range(3)]
        check("one statement cannot fill the disk", not any(r == "ok" for r in big), big)
        _, after = get("/sql-put?obj=other&size=1000")
        check("what was not written is not counted", after.startswith("ok:"), after)
        get("/keep?obj=other&size=20000000")
        p.send_signal(signal.SIGTERM)
        p.wait(timeout=20)
        used = sum(os.path.getsize(os.path.join(d, f)) for d, _, files in os.walk(data) for f in files)
        check("a sleeping object's memory has to fit", used < 12_000_000, used)
    finally:
        stop_clean(p)


def test_long_sql_and_regex(work):
    app = os.path.join(work, "turn-app")
    os.makedirs(app)
    with open(os.path.join(app, "wrangler.json"), "w") as f:
        json.dump({
            "main": "worker.js",
            "limits": {"cpu_ms": 5000},
            "durable_objects": {"bindings": [{"name": "DO", "class_name": "Obj"}]},
        }, f)
    with open(os.path.join(app, "worker.js"), "w") as f:
        f.write("""import { DurableObject } from "cloudflare:workers";
export class Obj extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.seen = 0;
  }
  async fetch(req) {
    const u = new URL(req.url).pathname;
    if (u === "/ping") { this.seen++; return new Response("seen:" + this.seen); }
    if (u === "/cross") {
      const { sql } = this.ctx.storage;
      sql.exec("CREATE TABLE IF NOT EXISTS n(x)");
      if (sql.exec("SELECT count(*) AS c FROM n").one().c === 0)
        for (let i = 0; i < 400; i++) sql.exec("INSERT INTO n VALUES (?)", i);
      try {
        sql.exec("SELECT sum(a.x * b.x * c.x * d.x) AS s FROM n a, n b, n c, n d").one();
        return new Response("finished");
      } catch (e) { return new Response("caught:" + e.name + ":" + e.message); }
    }
    if (u === "/rec") {
      try {
        this.ctx.storage.sql.exec("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT sum(x) FROM c").one();
        return new Response("finished");
      } catch (e) { return new Response("caught:" + e.name + ":" + e.message); }
    }
    if (u === "/re-wide") {
      try {
        const pat = "(" + Array.from({length: 200}, (_, i) => "x" + i).join("|") + "|a+)+b";
        const s = ("a".repeat(12) + "!").repeat(100000);
        return new Response("ok:" + new RegExp(pat).test(s));
      } catch (e) { return new Response("caught:" + e.name + ":" + e.message); }
    }
    if (u === "/re-exec") {
      try {
        const s = ("a".repeat(16) + "!").repeat(100000);
        return new Response("ok:" + /(a+)+b/.exec(s));
      } catch (e) { return new Response("caught:" + e.name + ":" + e.message); }
    }
    if (u === "/re-huge") {
      try {
        const s = ("a".repeat(15) + "!").repeat(200000);
        return new Response("ok:" + /(a+)+b/.test(s));
      } catch (e) { return new Response("caught:" + e.name + ":" + e.message); }
    }
    if (u === "/join") {
      try { return new Response("ok:" + new Uint8Array(1e6).join("x".repeat(1e5)).length); }
      catch (e) { return new Response("caught:" + e.name + ":" + e.message); }
    }
    return new Response("?");
  }
}
export default {
  fetch(req, env) {
    const u = new URL(req.url);
    return env.DO.getByName(u.searchParams.get("obj") ?? "bad").fetch(req);
  }
};
""")
    data = os.path.join(work, "turn-data")
    p = subprocess.Popen(
        [BLADE, "serve", app, "--port", str(PORT), "--data", data, "--cells", "1"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        assert wait_up(p, f"http://127.0.0.1:{PORT}/ping?obj=good")
        cells_before = child_pids(p.pid, "cell")
        for path, want in [
            ("/cross", "caught:Error:SQL error: query exceeds resource limit"),
            ("/rec", "caught:Error:SQL error: query exceeds resource limit"),
            ("/re-wide", "caught:RangeError:Regular expression match limit exceeded."),
            ("/re-exec", "caught:RangeError:Regular expression match limit exceeded."),
            ("/re-huge", "caught:RangeError:Regular expression match limit exceeded."),
            ("/join", "caught:RangeError:Invalid string length"),
        ]:
            t0 = time.monotonic()
            _, body = get(f"{path}?obj=bad")
            ms = int((time.monotonic() - t0) * 1000)
            check(f"{path} fails inside its own turn ({ms}ms)", body == want and ms < 5000, f"got={body!r} ms={ms}")
        cells_after = child_pids(p.pid, "cell")
        check("cell was not restarted by watchdog", cells_before == cells_after, f"{cells_before} -> {cells_after}")
        _, good = get("/ping?obj=good")
        check("neighbor object kept its memory", good == "seen:2", good)
    finally:
        stop_clean(p)


def test_endless_iterable(work):
    """A built-in that walks an iterable stays inside the memory limit, also when it never comes to an end."""
    app, log = os.path.join(work, "endless-app"), os.path.join(work, "endless.log")
    os.makedirs(app)
    with open(os.path.join(app, "wrangler.json"), "w") as f:
        json.dump({"main": "worker.js"}, f)
    with open(os.path.join(app, "worker.js"), "w") as f:
        f.write("""export default {
  fetch(req) {
    if (new URL(req.url).pathname === "/") return new Response("up");
    const next = () => ({ value: { kept: [1, 2, 3, 4, 5, 6, 7, 8] }, done: false });
    return new Response("made " + new Set({ [Symbol.iterator]: () => ({ next }) }).size);
  },
};
""")
    with open(log, "w") as f:
        p = subprocess.Popen(
            [BLADE, "serve", app, "--port", str(PORT), "--data", os.path.join(work, "endless-data"), "--cells", "1"],
            stdout=subprocess.DEVNULL, stderr=f,
        )
    try:
        assert wait_up(p, f"http://127.0.0.1:{PORT}/")
        code, _ = get("/endless")
        with open(log) as f:
            said = f.read()
        check("an endless iterable stops at the memory limit", code == 500 and "memory limit" in said, said)
    finally:
        stop_clean(p)


def test_garbage_in_one_turn(work):
    """What a turn makes and drops does not count towards the memory limit, wherever it was made."""
    app, log = os.path.join(work, "garbage-app"), os.path.join(work, "garbage.log")
    loops = {
        "buffers": "for (let i = 0; i < 100; i++) new Uint8Array(1e6).slice();",
        "arrays": "for (let i = 0; i < 200; i++) list.slice();",
        "objects": "for (let i = 0; i < 20; i++) list.map((x) => ({ x }));",
        "caught-errors": "list.forEach(() => { try { throw { a: [1, 2, 3, 4] }; } catch {} });" * 6,
        "comparators": "list.slice().sort((a, b) => ({ pad: [1, 2, 3, 4], valueOf: () => a - b }));",
        "iterator-helpers": "for (let i = 0; i < 6; i++) list.values().map((x) => ({ x, pad: [1, 2, 3, 4] })).forEach((o) => ({ o }));",
        "maps": "const m = new Map(list.map((x) => [x, x])); for (let i = 0; i < 6; i++) m.forEach((x) => ({ x, pad: [1, 2, 3, 4] }));",
    }
    os.makedirs(app)
    with open(os.path.join(app, "wrangler.json"), "w") as f:
        json.dump({"main": "worker.js"}, f)
    with open(os.path.join(app, "worker.js"), "w") as f:
        f.write("const list = Array.from({ length: 50000 }, (_, i) => i);\nconst loops = {\n")
        for name, code in loops.items():
            f.write(f'  "{name}"() {{ {code} }},\n')
        f.write("""};
export default {
  fetch(req) {
    loops[new URL(req.url).pathname.slice(1)]?.();
    return new Response("ok");
  },
};
""")
    with open(log, "w") as f:
        p = subprocess.Popen(
            [BLADE, "serve", app, "--port", str(PORT), "--data", os.path.join(work, "garbage-data"), "--cells", "1"],
            stdout=subprocess.DEVNULL, stderr=f,
        )
    try:
        assert wait_up(p, f"http://127.0.0.1:{PORT}/")
        for name in loops:
            code, _ = get(f"/{name}")
            with open(log) as f:
                said = f.read()
            check(f"garbage of one turn: {name}", code == 200, said)
    finally:
        stop_clean(p)


def test_alarm_on_a_full_disk(work):
    """An alarm that moves later in a turn that cannot be saved still runs when it was due."""
    app, disk = os.path.join(work, "alarm-app"), os.path.join(work, "small")
    os.makedirs(app)
    os.makedirs(disk)
    with open(os.path.join(app, "wrangler.json"), "w") as f:
        json.dump({"main": "worker.js", "durable_objects": {"bindings": [{"name": "OBJ", "class_name": "Obj"}]}}, f)
    with open(os.path.join(app, "worker.js"), "w") as f:
        f.write("""import { DurableObject } from "cloudflare:workers";
export class Obj extends DurableObject {
  async fetch(req) {
    const u = new URL(req.url), s = this.ctx.storage;
    if (u.pathname === "/set") await s.setAlarm(Date.now() + 3000);
    if (u.pathname === "/move") {
      s.setAlarm(Date.now() + 3600000);
      for (let i = 0; i < 12; i++) s.put("big" + i, "x".repeat(1 << 20));
    }
    return new Response("ran " + (await s.get("ran") ?? 0));
  }
  async alarm() { await this.ctx.storage.put("ran", (await this.ctx.storage.get("ran") ?? 0) + 1); }
}
export default { fetch: (r, env) => env.OBJ.getByName("a").fetch(r) };
""")
    # Some systems allow bwrap to make the namespace but refuse unshare -Ur.
    p = subprocess.Popen([
        "/usr/bin/bwrap", "--dev-bind", "/", "/", "--die-with-parent",
        "--size", str(8 << 20), "--tmpfs", disk, "--",
        BLADE, "serve", app, "--port", str(PORT), "--cells", "1", "--data", f"{disk}/data",
    ], stderr=subprocess.DEVNULL)
    try:
        check("starts on a small disk", wait_up(p, f"http://127.0.0.1:{PORT}/"))
        get("/set")
        code, _ = get("/move")
        check("a turn too large for the disk fails", code == 500, code)
        time.sleep(4.5)
        _, body = get("/")
        check("its alarm runs when it was due before", body == "ran 1", body)
    finally:
        stop_clean(p)


def test_worker_limits(work):
    from concurrent.futures import ThreadPoolExecutor
    from pathlib import Path
    app = Path(work) / "worker-limits"
    app.mkdir()
    (app / "wrangler.json").write_text(json.dumps({
        "name": "limits", "env": {"prod": {
            "limits": {"cpu_ms": 50, "subrequests": 5},
            "kv_namespaces": [{"binding": "KV"}],
            "services": [{"binding": "SELF", "service": "limits"}],
        }},
    }))
    # The top level takes longer than a turn may.
    (app / "worker.js").write_text("""
for (let i = 0; i < 3e7; i++);
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/spin") { for (;;) {} }
    if (path !== "/count") return new Response("up");
    let completed = 0;
    try {
      await fetch("data:,one"); completed++;
      await env.KV.get("key"); completed++;
      await env.SELF.fetch("https://self/"); completed++;
      await new Promise(resolve => setTimeout(resolve, 1));
      await Promise.all([env.KV.get("a"), env.KV.get("b")]); completed += 2;
      await env.SELF.fetch("https://self/");
      return new Response("over budget");
    } catch (e) { return new Response(completed + ":" + e.message); }
  }
};
""")
    with open(app / "log", "w+") as log:
        proc = subprocess.Popen([BLADE, "serve", app, "--env", "prod", "--port", str(PORT), "--cells", "1"], stderr=log)
        try:
            if not wait_up(proc, f"http://127.0.0.1:{PORT}/"):
                log.seek(0)
                raise RuntimeError(log.read())
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(get, ["/count"] * 8))
            check("each concurrent invocation gets five calls across awaits and bindings",
                  results == [(200, "5:Too many subrequests.")] * 8, results)
            start = time.monotonic()
            code, _ = get("/spin")
            elapsed = time.monotonic() - start
            log.seek(0)
            said = log.read()
            check("50 ms CPU budget stops an endless turn before the one second default",
                  code == 500 and elapsed < 0.9 and "exceeded a limit" in said, (code, elapsed, said))
            check("fresh VM after CPU limit", get("/") == (200, "up"))
        finally:
            stop_clean(proc)


def main():
    with tempfile.TemporaryDirectory() as work:
        test_signals_and_die_with_parent(work)
        test_worker_limits(work)
        test_disk_limits(work)
        test_long_sql_and_regex(work)
        test_endless_iterable(work)
        test_garbage_in_one_turn(work)
        test_alarm_on_a_full_disk(work)
    raise SystemExit(bad != 0)


if __name__ == "__main__":
    main()
