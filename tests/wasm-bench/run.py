#!/usr/bin/env python3
"""Compare the pinned engine and its patch, or two running Workers with --http."""
import argparse
from contextlib import contextmanager
from http.client import HTTPConnection
from pathlib import Path
import platform
import shutil
import socket
import statistics
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PATCH = ROOT / "patches/bless-wasm-aot.patch"


def build(work, name, baseline):
    target = work / name
    shutil.copytree(ROOT / "vendor/bless/pkg/wasm", target / "bless/pkg/wasm")
    if baseline:
        # The patch also wires the VM's deadline into the fuel refill.
        shutil.copytree(ROOT / "vendor/bless/pkg/bless", target / "bless/pkg/bless")
        with PATCH.open("rb") as patch:
            subprocess.run(["patch", "-R", "-s", "-p1"], stdin=patch, cwd=target, check=True)
    (target / "workspace.blood").write_text('Workspace { members: ["bench", "bless/pkg/wasm"] }\n')
    (target / "bench").mkdir()
    for source in HERE.glob("*.blood"):
        shutil.copy(source, target / "bench")
    subprocess.run(["blood", "build", "--release", "kernels.main", "-o", "run"], cwd=target, check=True)
    return target / "run"


def native(binary, answers):
    rows = subprocess.check_output([binary], cwd=HERE, text=True, timeout=60)
    times = {}
    for row in rows.splitlines():
        name, result, ns = row.split()
        if name in times or answers[name] != result:
            raise ValueError(f"{name} returned {result}, expected {answers[name]}")
        times[name] = int(ns)
    if times.keys() != answers.keys():
        raise ValueError(f"incomplete run {rows}")
    return times


@contextmanager
def worker(work, blade):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    if blade:
        cmd = [ROOT / "bin/blade", "serve", HERE, "--cells", "1", "--port", str(port), "--data", work / "data"]
    else:
        arch = {"x86_64": "64", "aarch64": "arm64"}[platform.machine()]
        binary = ROOT / f"tests/workerd/node_modules/@cloudflare/workerd-linux-{arch}/bin/workerd"
        cmd = [binary, "serve", "wrangler.json", "--experimental", "-s", f"http=127.0.0.1:{port}"]
    with subprocess.Popen(cmd, cwd=HERE, stdout=subprocess.DEVNULL) as child:
        conn = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            for _ in range(500):
                if child.poll() is not None:
                    raise RuntimeError(f"server exited with {child.returncode}")
                try:
                    conn.connect()
                    break
                except ConnectionRefusedError:
                    time.sleep(0.02)
            else:
                raise TimeoutError("no listener")
            yield conn
        finally:
            conn.close()
            child.terminate()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()


def request(conn, answers):
    times = {}
    for name, result in answers.items():
        start = time.perf_counter_ns()
        conn.request("GET", "/" + name)
        response = conn.getresponse()
        value = response.read().decode()
        times[name] = time.perf_counter_ns() - start
        if response.status != 200 or value != result:
            raise ValueError(f"{name} returned HTTP {response.status} {value}, expected {result}")
    return times


def compare(runners, measure, answers, repeats):
    times = {key: {k: [] for k in answers} for key in runners}
    for _ in range(repeats):
        for key, runner in runners.items():
            for name, ns in measure(runner, answers).items():
                times[key][name].append(ns)
                print(key, name, answers[name], ns, flush=True)
    first, second = runners
    for name in answers:
        a, b = times[first][name], times[second][name]
        def summary(xs):
            return f"{statistics.median(xs):,} ns ({min(xs):,}–{max(xs):,})"
        print(f"{name} {first} {summary(a)}, {second} {summary(b)}, "
              f"{first}/{second} {statistics.median(a) / statistics.median(b):.2f}x")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--http", action="store_true")
    parser.add_argument("--runs", type=int, default=7)
    options = parser.parse_args()
    if options.runs < 1:
        parser.error("--runs must be positive")
    reference = subprocess.check_output(["node", "-e", """
        const mod = new WebAssembly.Module(require("fs").readFileSync("kernels.wasm"));
        for (const [name, run] of Object.entries(new WebAssembly.Instance(mod).exports)) {
            const value = run();
            console.log(name, BigInt.asUintN(typeof value === "number" ? 32 : 64, BigInt(value)).toString());
        }
    """], cwd=HERE, text=True)
    answers = dict(line.split() for line in reference.splitlines())
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        if options.http:
            with worker(work, True) as blade, worker(work, False) as workerd:
                for conn in [blade, workerd]:
                    request(conn, answers)
                compare({"blade": blade, "workerd": workerd}, request, answers, options.runs)
        else:
            subprocess.run(["./scripts/deps.sh"], cwd=ROOT, check=True)
            stack = build(work, "stack", True)
            registers = build(work, "registers", False)
            compare({"stack": stack, "registers": registers}, native, answers, options.runs)


if __name__ == "__main__":
    main()
