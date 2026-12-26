# What a WebAssembly call takes

Run `tests/wasm-bench/run.py` from the checkout with Blood 0.0.22, Python 3 and Node.
It makes two temporary workspaces from the same pinned sources, reverses
`patches/bless-wasm-aot.patch` in one and builds both with `blood build --release`.
The working copy of Bless is left alone. To rebuild the input with WABT 1.0.39,
run `wat2wasm kernels.wat -o kernels.wasm` here.

The clock is `std.perf.now_ns()`, from the first `Run.go` to its answer, with a refill
every 10,000 units as in Bless. Reading, checking and instantiating the module,
filling its memory, preparing the call and one warm call are outside that time.
Each answer must agree with Node, down to the bits of the floating point result.
The two builds take turns seven times. `--runs N` changes the count.

For the time a client sees, run `./scripts/build.sh --static`, `npm --prefix tests/workerd ci --ignore-scripts`
and `tests/wasm-bench/run.py --http`. It serves the same Worker locally on BLADE and
the workerd pinned in this tree, warms each once, then times a request through
reading its whole answer, over a connection it keeps open. The Worker does one
call per request. A non-200, wrong answer or timeout fails the run.

## One run

Linux x86-64 on a KVM guest, AMD EPYC at 2.8 GHz, Blood 0.0.22, Bless
`7530350`, Node 24.24.0. Both commands ran under `taskset -c 4,5`. Times below
are the median of seven runs in nanoseconds, with the smallest and largest
in parentheses. Every run gave the answer in the second column.

| Wasm call | Answer | Stack (ns) | Registers (ns) | Stack time / register time |
|---|---:|---:|---:|---:|
| CRC-32 of 1 MiB | 113316599 | 437,523,886 (410,054,599–607,971,961) | 240,600,580 (215,383,558–317,262,853) | 1.82× |
| 4 million 2D rotations, f64 | 13831305002292998613 | 310,238,758 (265,263,150–357,520,031) | 87,203,967 (78,731,968–94,237,590) | 3.56× |
| 4 million links through 4,096 records | 1490501376 | 257,300,784 (239,594,792–342,225,108) | 118,566,307 (111,776,894–164,830,922) | 2.17× |
| Fibonacci of 31, with a call to add | 1346269 | 205,103,583 (179,969,871–276,089,098) | 186,100,566 (180,350,750–194,336,084) | 1.10× |

Both interpreters used one CPU core in separate profiling runs. In the rotation,
one instruction handles two products and their sum or difference. The walk checks
the four fields of a record together. In Fibonacci the compiler inlines the
addition, but the recursive calls still need frames. The timing ranges overlap,
so the measurements don't establish a speedup for Fibonacci.

The second comparison used `./scripts/build.sh --static` and workerd
`1.20261211.1` on the same guest. It includes the Worker and HTTP on both sides.

| Request | BLADE (ns) | workerd (ns) | BLADE time / workerd time |
|---|---:|---:|---:|
| `/crc32` | 225,006,588 (200,702,452–294,085,161) | 13,172,385 (10,832,873–20,111,126) | 17.08× |
| `/rotate` | 91,533,242 (83,551,140–95,578,429) | 12,217,955 (10,972,027–16,875,223) | 7.49× |
| `/walk` | 128,961,535 (118,710,951–156,646,279) | 11,579,545 (10,123,450–18,039,450) | 11.14× |
| `/fib` | 196,606,451 (183,574,621–238,422,222) | 11,978,309 (9,065,377–20,349,303) | 16.41× |

These are four small loops. They say little about the time to load a module,
to run a whole package or to make a request that spends most of its time on I/O.
