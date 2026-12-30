---
title: Architecture
description: The processes, their protocol, turns, hibernation and several nodes, in detail.
group: Inside
order: 12
---

![front connects clients, the cells, egress, fleet and other nodes](processes.svg)

Five kinds of process, all the same binary. They talk only through **links**: Unix sockets for control, signing and the frames below.

| Process | Runs | Can reach |
|---|---|---|
| `blade serve` | Starts and ends the others. Holds the TLS signing key and unwraps secret bindings | Everything the user can |
| `front` | No program code. Serves HTTP, HTTPS and WebSockets, routes frames, watches the others | Its sockets. With a bucket, the network too, for the other nodes |
| `cell` | Every VM of its shard | Its link, the app and its assets (read-only), its partitions' directories |
| `egress` | Outbound `fetch`, sockets and Workers AI, when enabled | Its link, the network and operator credentials for outbound calls |
| `fleet` | Everything about the bucket, only when there is one | Its link, the data directory and the network |

Each but the first runs in a jail that `bwrap` makes, as its only process: no files but the binary and what the table
says, no `/proc`, no capabilities, and no network of the machine unless it needs one. `seccomp.blood` lists the system
calls that each role may make. Any other ends the process: nothing in the jail can start a process, open a kind of socket
that the role has no use for, or reach the parts of the kernel where most of its holes were.

`bwrap` installs the first filter before it runs `/blade`, so that filter permits `execve`. At entry every
role stacks a second filter before reading requests or starting threads. It kills the process on `execve`,
`execveat` or an attempt to make memory executable, including in builds that loaded shared libraries.
The first filter already denies `memfd_create` and `uselib`. A program written to a writable bind cannot
replace the role, even on a filesystem that permits execution. If the kernel or sandbox refuses the second
filter, the process does not start. `egress` and `fleet` also limit their threads
with `RLIMIT_NPROC` on Linux 5.14 and later, which count them per jail. `RLIMIT_FSIZE` bounds a single file.

The cell and fleet open data files with `openat2` beneath `/data` without following links. On `ENOSYS`
they walk one component at a time with `O_NOFOLLOW`. `tests/escape.py` exercises both filters.

A process gets its link as an open descriptor when it starts, and can neither find nor open another one. The first
process (`pkg/keeper`) opens the sockets that `front` listens on, makes the links, and sends `front` its ends of them. On
that link `front` replies a byte at a time, to start or replace processes, say that it serves or how a deployment ended.
The bucket's credentials go from the first process to `fleet`, past `front`.

On `SIGINT` or `SIGTERM`, the first process closes its link to `front`. With a bucket, `front` stays up to relay
the final snapshots. Otherwise the cells hibernate their objects when their links close. After 12 seconds the first
process kills whatever still runs. A second signal ends the wait at once. When the first process is killed, the kernel kills the
others, even one that hangs (`--die-with-parent`). That costs the memory of the objects that were awake, but nothing
that was confirmed, and the data directory is free for the next start.

In a cell `/data` holds only the partitions it owns, bound to `/data/part-0` through `/data/part-f`.
The app and services are always at `/app` and `/services/N`, even when they came from the bucket. A link where one of blade's own
directories should be is refused: it may have come with the app. The jails write errors to the terminal, but cannot read it.

Trust runs one way. `blade serve` does not trust `front`, `front` treats every frame as hostile input, `cell` treats every host call as hostile input, and
nothing in JavaScript is a security boundary.

## Secrets and operator sockets

At startup the privileged process reads the `--secrets` file once and the `.dev.vars` file
of a local app, and passes the merged bindings to the cells through their private startup
environment. The main Worker receives them when linking, after bundling. Its objects hibernate
like all others, so a heap with secrets in it is written to the data directory and the bucket.
A changed file only takes effect after a restart: with secrets the build carries their hash,
and a snapshot loads only where they still hold. The hash travels only with snapshots, beside
the heap that already holds the values. Worker logs,
URLs, tails and application data may still contain anything the Worker puts there.

Keeper passes the optional admin descriptor to front. The poller handles a bounded set of
single-request connections outside the Worker switch. Readiness follows the existing startup
and rollout states. Fleet obtains the lease before reporting ready and fences itself on loss.
The switch counts answered requests, including egress, using bounded labels. Once per second
cell pongs report turn and hibernation deltas and current awake objects. Fleet pongs report
uploads and the LTX backlog. Counters last for the lifetime of front. A crash can lose the last
interval of a cell's measurements.

## Inbound connections

`front` takes the peer address with `accept4`. HTTP/1.1 and HTTP/2 use the same rules for
[proxy headers](cli.md#behind-a-proxy). Each request gets one `CF-Connecting-IP` and a fresh `cf`
with `httpProtocol`. Only a TLS connection adds `tlsVersion` and `tlsCipher`, from the handshake.
A forwarded scheme changes the URL alone. A service call carries the caller's `cf`.

Without TLS the poller reads and writes HTTP/1.1 directly. With `--tls-cert` and `--tls-key`, keeper opens both
files, checks the leaf-first certificate chain and matching private key, and passes a signing socket over the
descriptor link before the listener. The key must be outside the app, service projects, esbuild workspaces
and data directory and have no other hard links. The front jail gets neither a file nor the key bytes. The socket carries the public chain to `front`
and a fixed-size request back for each handshake. Keeper signs only a 32- or 48-byte transcript hash with the
TLS 1.3 server CertificateVerify context it supplies itself. The reply names the connection. ClientHello,
ephemeral secrets, record encryption and ALPN all stay in `front`. The handshake has ten seconds to finish.

On `SIGHUP` keeper checks a replacement pair before switching generations. A failed reload leaves the last
valid pair in use. Keeper keeps one prior key for handshakes underway. Each established connection already
has its traffic keys, so a reload leaves it alone. Neither application frames nor the data and deployment
paths carry signing material.

ALPN prefers `h2`, then `http/1.1`. Clients without ALPN get HTTP/1.1, including WebSocket upgrades.
`pkg/front/h2.blood` runs Blood's streaming HTTP/2 and HPACK state machines on the same poller. One connection
is one switch port. Each stream number identifies its request and upload, and the response uses the stream id
the switch assigns. A reset abandons just that request and cancels its streams. Each upload starts with 256 KiB
of stream credit. The connection window reopens as frames pass to the switch, and the stream window reopens as
the cell reads. In the other direction, credit returns when both peer windows have allowed the data through
and the encrypted bytes have left the socket.

A connection allows 64 simultaneous streams, 16 KiB frames, 100 fields, 31 KiB per header block, eight
continuations, a 4 KiB HPACK decoder table and 32 resets or refusals. Response literals use Huffman coding
when shorter and never enter a shared dynamic table. A burst of more than 128 consecutive idle frames or
more than 2,048 control and small frames in a second closes the connection. Pending DATA and socket output
each have a 16 MiB ceiling. Stalled streams time out after 30 seconds.

## Objects and shards

An object is a class and a 64-digit hex id. The id's first digit is its **partition** (0 to 15), and
partition modulo the number of cells is the cell that owns it, with a bucket as without one. The cell
holds a lock on `DATA/part-X/lock` while it lives, so a second `blade` cannot start on the same data. One
process owns an object at a time, so its file has one writer. On disk an object is
`DATA/part-X/CLASS/ID.sqlite`, or with a bucket `DATA/part-X/CLASS/ID.EPOCH.sqlite` with its `LTX`
changes beside it, where `X` is the partition's hex digit. The alarm index is
`DATA/part-X/alarms.sqlite`, one file per partition, so the number of cells can change between runs.
0.1.0-beta.1 wrote `DATA/CLASS/ID.sqlite` and `DATA/alarms-N.sqlite` instead; `blade serve` moves
those into the partition directories, with their logs first, before any process starts.

Every cell also has a worker VM, and one for each `--service`. `front` hands their requests to the cells in turn. A
service shares the process of the app, as it does on Cloudflare, but not the VM: it has its own globals, `env` and
classes. KV, D1 and R2 with the same id are the same store in both.

Only a client port can send to `ingress`. The switch picks a cell as usual. The cell matches the
URL against the [routes](configuration.md#routes) it read when it linked the app. A request held
while a cell changes versions thus takes the routes, code and files of the same version.

In a Durable Object binding, `script_name` names the Worker that exports the class. It need have no binding for it
itself. Two Workers cannot own classes of the same name. Neither the name on disk nor a request for the object
says which Worker it belongs to.

Before a local start, the keeper locks the data directory and every partition. It checks the Workers in a cell
without data. `DATA/migrations.json` holds the tags already applied and a digest of each step. After checking
all destinations it records the next step as pending, by syncing a file, renaming it and syncing its directory.
A retry can then find a class under either name. It moves the directory, clears the snapshots in `_blade_meta`
and changes the `CLASS/` prefix of alarm keys. A deletion removes the directory and its alarm keys.
Only after all partitions have been synced does the tag join the list.

`idFromName` hashes the first name of a class through all its moves. Its snapshot build includes the last
move too, so even a transfer to identical code cannot restore the old VM.

An unscoped id keeps its original encoding. A namespace scoped by `jurisdiction()` puts a tag in the last
16 hex digits of each id, leaving the partition digit distributed across cells. The tag survives conversion
to a string, RPC and a restart. The supported names are `eu`, `us`, `fedramp` and `fedramp-high`. These
separate identities on the same hosts. They provide no placement or regulatory guarantee. Standalone
workerd refuses all named jurisdictions, so the differential covers its default scope and unknown names.
Workers and objects can create named scopes. An id is an opaque digest: its class namespace cannot be
told from the id alone.

### Facets

A facet runs in its parent's VM with its own instance, input gate, storage and child map. Calls through two
handles for the same name share startup. Aborting that incarnation rejects calls on its handles and lets
the next `get` start it again. A child inherits its parent's id unless startup supplies one. Its storage
key is independent of that id. It concatenates a fixed-length hash of each name on the path from the root,
so deleting a subtree takes one key range and a slash inside a name is ordinary data.

The root keeps a row per 4 KiB page in `_blade_facet_pages` and an extent and alarm record per path in
`_blade_facet_meta`. First use converts legacy `_blade_facets` images in the root transaction. Opening a
private SQLite connection reads the extent, header and catalog. On a cache miss the pager looks up the
page by path and number in the root transaction. A missing page inside the extent reads as zeros.
Only changed pages and changes of extent go back to the root. These include spilled pages and changes
to the header alone. LTX replication and snapshot invalidation cover the whole tree. Cloning first
publishes pending source writes and replaces the destination range in a savepoint. A new handle starts
a fresh instance with the copied storage.

The partition index and fleet hints carry the minimum of the root alarm and all facet alarms. Each handler
sees only its own alarm. The host commits a retry for the selected path before delivery and stores the
exported class names and optional ids needed to restart that path after a crash. A replacement alarm on a
sibling cannot cancel that retry. Facets share the parent's budget and do not hibernate WebSockets.

## Turns

A cell is single-threaded and runs one **turn** at a time: it delivers one message to one VM and lets every microtask
settle. A turn has a second of processor time by default and up to 1.5 seconds more by the wall clock.
Each Worker and its objects use the smaller of its `limits.cpu_ms` and the node's `--max-cpu-ms`. The top level of a
program has at least a second, as on Cloudflare.
The VM has 64 MB of memory. An `await` on anything outside the VM ends the
turn, and other events run meanwhile, in the same object too.

For a table scan in the root object, `sql.exec` steps onto the first row and keeps the prepared statement in the store.
Each `next()` advances it before returning the previous row. Exhaustion, failure, `close()` and disposal
release the statement. A statement that stays open would keep the next event from writing, so at the end of
the turn the store reads what open cursors have left, up to 8 MiB for all of them, and closes them. A cursor with
more throws when it goes on. Queries also release what belongs to cursors that have been collected. `toArray()`
takes rows by the megabyte. A turn that only reads opens a transaction for the cursor, but leaves the snapshot alone. A write with `RETURNING` buffers its result and records its own change
count before another statement can run. Facets buffer query results because the private database closes
at the end of the turn. Read counters track the rows stepped, so queries that filter or aggregate many
rows can differ from workerd's counts of underlying index and table reads.

Nothing interrupts a call from the VM into Blood, so the long ones limit themselves: an SQL statement ends at 90%
of what the turn may use of the processor, and a regular expression after a number of steps. Both throw. For what is left there is the watchdog.

What a turn did leaves the cell only when it succeeded:

1. The turn runs. Its storage writes are in one open transaction, its frames wait in an outbox.
2. The transaction commits.
3. The disk has it. Before a cell waits for that it runs what else has arrived, for 5 ms at most, so that writes to an object that
   come together share the wait.
4. The outbox is sent.

An open storage savepoint keeps the transaction open across turns. The object can send a subrequest and
resume its callback. The storage and alarm changes commit when the last savepoint closes. A failed
`blockConcurrencyWhile` discards the turn's frames and rolls back the transaction before the next instance starts.
The cell rejects all the calls still owed by that instance. A stub that saw the failure remembers it.

The VM tracks the current critical section in the async context. Its child sections take turns in call order.
Timers and subrequest completions wait for the children of the section that armed them. A handler's own
timers wait for the whole gate. The VM checks at delivery, including for timers armed before the section opened.

Before a write that may need space, `storage.blood` compares the size of the object with `--max-object-bytes`, and what
all objects of the cell have on the disk, as of their last commits, with the cell's part of `--max-data-bytes`. The one
statement that passes the limit is still taken, up to 8 MB beyond it. There the database itself stops growing, which
costs the event all it wrote.

A turn that hits a limit is rolled back and its outbox dropped. Its VM is destroyed, and every request the VM still
owed an answer gets an error.

The time of day stands still within a turn, as on Cloudflare: a program that can time its own work can learn what
caches hold. A turn's time limit uses another clock.

A handler can span many turns. Its subrequests share a counter in the VM's async context. Promises and
timers carry that counter across turns. A new request has its own counter, even in the same VM. The node caps
`limits.subrequests` at `--max-subrequests`. Each outgoing call, including each hop to a bound service, costs one.
The service receives a new invocation at the same entrypoint with the same props. Relative redirects use the
previous URL. When a redirect preserves the body, only a buffered body can be sent again.

## Bookmarks

The root keeps a short LTX chain in `_blade_history`. Before a commit the pager names the pages
the turn wrote, including the pages of facets. The store records those pages before it adds the row
itself. The row and the change reach the WAL together. The same row goes to the bucket and the voters
in the usual LTX file. A merge can discard the file of an individual commit without losing its point.

Each row has a serial, a wall time in milliseconds and the exact bookmark issued for that object.
The serial orders commits even in one millisecond. A time names the last commit at or before it.
The first row holds the live pages. After 128 points or when space runs low, a new base replaces
the chain. The budget is the smaller of 8 MiB and a quarter of the object limit. Both object and disk
limits count the journal. A database over 32 MiB or a frame that does not fit can lose its history.

Row zero names the point chosen for restore. Choosing one leaves a wakeup. The session can still read and write. On the next
open, before loading a VM, the store checks and replays the frames into a private copy. It rebuilds
the live trees to reclaim the space the journal used, drops the VM snapshot and carries the old points
over for undo. One WAL commit replaces the database and clears the choice. This change, too, has to
reach the disk or be confirmed by the fleet before the object can answer.

## Tail Workers

When linking the app, `config.resolve_tails` resolves every edge by service name and rejects cycles.
The edges stay in the producer's `WorkerProgram`, separate from the services it may call. The same
linker checks the inputs to `blade deploy`. The bundle carries the original configs and service directories.

Each cell can hold 128 producer traces. The switch's request number identifies the invocation in its
Worker VM. A private entry in the asynchronous context follows the handler, including nested `waitUntil`
calls. Bless reports console arguments before formatting and channel publications before subscribers run.
The runtime posts these observations to the cell immediately, so later mutations cannot change them.
A VM can contribute data only to an existing trace of its own. The cell counts at most 128 observations
and 64 KiB per trace. It reads them even from a failed turn, then drops the rest of that turn's outbox.

Wall time spans the invocation. The cell adds up thread CPU time for the initial turn and the turns
resumed by its timers, replies and incoming streams. When a limit stops a VM the cell reports
`exceededCpu` or `exceededMemory` for the running invocation and `canceled` for interrupted ones.
An uncaught exception, including a rejected `waitUntil`, yields `exception`.

Once the response has left and the last background task has settled, the cell sends a separate
request to each tail through the switch. Only the cell uses serial zero. The switch checks that serial
and the sending port, and `Cell.may_send_req` refuses tail events from every VM. The consumer answers
after its own background work settles. Each cell allows 32 such requests in flight, dropping excess
deliveries without retry. A tail invocation never starts another trace.

## OpenTelemetry

OpenTelemetry uses the same invocation records, including for user Durable Objects. The cell creates
root IDs from a random seed and a per-cell counter, validates incoming W3C version-zero `traceparent`,
and supplies the context to the runtime's asynchronous event state. Fetch and RPC requests receive a
fresh child span ID and carry `traceparent` and bounded `tracestate`; replies close the client spans.
OTLP JSON includes Unix nanosecond strings, service name, HTTP attributes, CPU time, exception events,
and correlated console and diagnostics logs. The operator's endpoint and headers never enter a VM.

Only cell-originated serial-zero requests may use the OTLP egress route. Egress acknowledges admission
immediately and exports on a dedicated worker with eight queued batches of at most 256 KiB, dropping
the oldest on overflow. `x-blade-otel-dropped` reports cumulative queue drops, and the resource attribute
`blade.telemetry.dropped` counts cell admission drops. The export request has a
two-second timeout, refuses redirects, closes the response without consuming its body, and never
retries. Shutdown does not drain telemetry. Collector access bypasses the egress allowlist only for
these operator requests; normal Worker fetches retain their usual checks.

## Programs and VMs

The top level of a program, with the runtime before it, runs once per cell and program. Every VM starts as a copy of
the VM that ran it, which costs about a millisecond. So the top level cannot do I/O, set timers or get random values:
its result is everyone's. The compiled program and the strings that exist then are not copied: a cell runs one VM at a
time and lends it both for that turn. Neither ever changes, so a VM holds, collects and saves only the strings it made
itself. The functions that the top level made and the properties of its objects are shared too. A VM takes its own copy of
one that it changes.

A VM collects its garbage after its answer is on the way: once nothing has come for a millisecond, or once there is much. Most
collections take for granted what the VM still shares with the program and look only at the rest, in about 0.1 ms. One in 16
looks at everything, for what a program lets go of that it had from the start.

Before bundling, `config.select` resolves each Worker's `--env`, discarding the other environments. It inherits what
Wrangler does, and takes bindings, queues, vars and defines only from the selected section. Unbundled cells select
again when reading the local source. Deploy writes the resolved JSON into the archive even for unbundled apps.
Nodes read the limits from that archive and apply their own ceilings. Both effective limits enter the snapshot key.

Each define is one argument to jailed esbuild. The bundled config drops defines so the cell applies them only
once. For unbundled modules the Bless ESM lowerer edits identifier expressions after stripping types. Its lexer
finds the last token of a dotted reference. Strings, comments, regex literals and built-in modules are left alone.

If the app has esbuild, `blade serve` bundles it into `DATA/.bundle` first and the cells run that. esbuild is a program
that came with the app, so it has a jail too: the project read-only and without the data, no network, and an empty
environment. It can write only to an empty directory made for it, and from there BLADE takes `worker.js` and the modules it imports,
no links and nothing larger than 16 MiB, once every process of the jail has ended.

### Module registry

`pkg/config/rules.blood` matches each path against the ordered module rules. The linker in `pkg/cell/modules.blood`
walks the same imports for startup and deploy. It keeps the original bytes for upload. When esbuild copies an asset,
its metafile maps the generated name back to the path that selects the rule. The linker emits a separate entry for
each script, text string, binary file, or compiled Wasm module.

`js/modules.ts` caches the module record before executing a CommonJS factory. A circular `require()` sees the
exports assigned so far. The new registry uses `file:///bundle/` URLs and keeps query strings in the cache key.
The legacy registry uses paths. The selected registry also determines `import.meta` and what a CommonJS caller sees
when it loads an ES module. The linker records the source offsets changed by lowering so a stack can report the
original file, line, and column. Only linker-created entries have access to internal Node modules.

### Worker Loaders

A loader call carries a module table and a separate list of bindings. The cell checks the loader binding and each
delegated destination against the sending VM. It builds the child from the supplied modules entirely in memory.
The child owns its program, heap, and globals. It has no object store, assets directory, or direct network route.
A delegated Fetcher handles global HTTP requests, including each redirect. The cell enforces these restrictions even
when a program calls a host function directly.

The switch returns loader calls to the originating cell through the usual request and stream protocol. The cell stamps
the sender's VM serial on the request. Only that parent or the child itself can address the child. Cells with loaders
reserve eight slots before the Durable Objects. A load replaces the least recently used idle child. If all slots have
outstanding work, the load fails. A new serial prevents a stale stub from reaching the replacement.

The cell caps child CPU time and subrequests at the parent VM's effective limits. Tail destinations are
checked as parent service grants and held separately from the child's bindings. The normal invocation
trace includes child logs and limit failures. A loaded Durable Object class runs in that VM. Its parent
lends it an opaque token for one facet's SQL, KV and savepoints. The host resolves the parent by serial
and holds child messages behind the parent's disk or replication confirmation.

## Static assets

Each Worker may have a directory of files, relative to the config even when the code was bundled. A cell gets it
read-only at `/assets`, or `/service-assets/N` for the Worker at `/services/N`. As under `/app`, an empty read-only
directory stands in for the data wherever it would show, and for `.blade` left by an earlier run.

Each Worker reads its own `.assetsignore`, `_redirects` and `_headers` at link time. Deploy packs those files as
configuration so a cell starting from the bucket reads the same rules. The host and the uploader both check each
path component. A basename matches at any depth, a leading slash anchors a pattern, `*` stays in one name and
`**` can span directories. A trailing slash selects directories. A later `!` can restore a file under a visible
parent. Even a negation cannot publish the control files, `.env*`, `.dev.vars*`, `.git`, `.DS_Store` or `.blade`.

After `run_worker_first`, `js/assets.ts` checks `_redirects` before looking up a file or its clean URL. The first
match wins. Up to 2,000 literal paths share a lookup table, with at most 100 dynamic rules for `:name` or `*`.
A redirect keeps query keys the destination did not supply. A `200` rewrite looks up the local target once,
without another redirect or a change to the browser's URL. Up to 100 `_headers` blocks run in declaration order
on file responses, including ranges, conditional responses and fallbacks. A rewrite can match the incoming
path and the target. The first assignment replaces a default, later ones append, and `!` removes a header.
Responses the Worker makes itself keep their own headers.

The file lookup normally precedes the Worker's `fetch`.
A call to the binding looks for it the same way, but never calls the Worker. Without a script there is only this lookup.
With one, a miss goes to the Worker. The single page or the nearest `404.html` can answer instead for a navigation
(from 2025-04-01 on), or when a list of routes leaves the request to the files.

The host takes the directory from the program that runs, also for an object of another Worker. It opens each name
relative to the directory it just opened, refusing links all the way. A file with another hard link is refused too.
The ETag names the device, inode, length and times of the last write and change. Each pull checks them and reads
at most 64 KiB. No descriptor waits for a reader, and a file that changes under one breaks the stream.

## WebAssembly

Bless's `pkg/wasm` checks the `.wasm` files an app imports when a cell starts, and a bad one keeps `blade` from starting, like a
syntax error. It turns them into code for an interpreter, so the jail can go on forbidding executable memory. Compiled modules
never change: they are beside the program, and lent with it. A module in the heap of a VM is a number, and the program's build
covers the bytes.

The interpreter works on registers: the slots of a function's frame, the locals first. Every place of the stack has one slot, so
all ways to a label agree. A `local.get` only names the local until something overwrites it, and arguments are already the first
slots of the callee's frame. Accesses to one record share one bounds check where nothing can be seen between them. A block pays
for all its instructions when it is entered, and every jump back enters one.

An instance, a memory, a table and a global are objects of the heap. The bytes of a memory are those of its
`ArrayBuffer`, so nothing is copied between the two: a running instance takes them out of the heap, and puts them back
before a call to JavaScript or to another instance. `memory.grow` leaves the old buffer detached, and answers -1 beyond
the 64 MB of the VM; tables count too. The interpreter stops when its fuel is used up, so a turn has the same time limit as
one of JavaScript, whatever it calls. Snapshots have the state of all of them, and write long runs of zeros as a number. A
`v128` is two values on the stack of the interpreter, and never leaves WebAssembly.

With `nodejs_compat` the program also holds `node:buffer`, `node:process` and `node:timers`, which are behind that flag's
globals and run when the first of those is used, and every other `node:` module the app imports or asks for with `require`. One that BLADE lacks loads too, and
throws when it is used: packages import some that they rarely need. They are JavaScript on top of the web APIs and get
nothing from outside the VM that a program does not have. `AsyncLocalStorage` needs the engine: every promise reaction
carries the context of the code that made it. Each event starts without the caller's stores.

`node:fs` and `node:fs/promises` share one tree implementation and descriptor table in JavaScript. The linker gives the
filesystem module access to the app's linked JavaScript for the read-only `/bundle`. With `no_bundle` the modules keep
their names. Otherwise they appear together as `index.js`. The VM implements the four character devices in `/dev`.
A path lookup, even through a symbolic link, only walks this tree. There is no host file operation behind it.

An invocation's async context selects its own `/tmp`, including in timers, response streams and `waitUntil`. When the
invocation finishes, the directory loses its entries. A descriptor can still hold an unlinked file until close.
The count of temporary inodes (4,096), the limit on their contents and link targets (16 MiB), and the descriptor
limit (4,096) apply across the VM, including simultaneous requests. A write past the limit fails before allocating
the larger buffer. These limits are in addition to the VM's own heap limit.

`node:http` and `node:https` send client requests through the same `fetch` as Worker code, with manual redirects.
The caller sees the redirect, and every new request goes through the egress allowlist and address checks.
`server.listen()` registers a port in a map local to the VM. `httpServerHandler` from `cloudflare:node` can register
a server itself or look one up by port. It dispatches the Worker's request as the server's `request` event.
An `IncomingMessage` reads from a web stream on demand. A write to a `ServerResponse` or `ClientRequest` waits
for the web stream to take the chunk before completing the write. No cell opens a network socket.

The web's streams, `URLPattern`, `structuredClone` and the message ports are in Bless's library, in Blood, which follows the standard's
algorithms step by step; what only Workers have is there too. The engine's `URL` follows the standard's parser, and the official tests
of the web (`tests/wpt/`) judge all of it.

`crypto.subtle` is in two halves, both in Bless: `js/keys.ts` and `js/subtle.ts` know keys, formats and which error comes
when, and `pkg/crypto` computes. What Blood's library lacks is there: AES by blocks, without tables that a key could be read from by
timing, and what RSA puts around a message. RSA itself is Blood's, from the inside of its `tls` (`pkg/rsa`).

`node:stream` follows Node's own algorithm, because packages count on the order of its events, but `process.nextTick` is
a microtask, as in workerd. `tests/node/` compares that order on Node, workerd and BLADE.

A `CompressionStream`, and a stream of `node:zlib`, has its state outside the VM, in a table that belongs to it. A call
encodes 32 KiB or decodes at most 64 KiB and the reader sets the pace. Even a single copy in Brotli may take many
calls. What the next copy can refer to stays in a window, 32 KiB for DEFLATE, up to 16 MiB for Brotli, grown as
bytes come out. The state does not hibernate: a stream that was open then fails.

### HTMLRewriter

`js/html.ts` takes the response body once and returns a byte stream. Its first pull opens a parser in the VM's
table in `pkg/cell`. Each call to `pkg/rewriter` takes up to 16 KiB, returns the consumed length and a batch of at most
129 events, and leaves the rest of the input chunk with the reader. A split UTF-8 scalar waits for the next chunk.
Ordinary text goes out immediately, with a final empty text event when the node ends. A quoted attribute, comment
or partial end tag can span calls. Script, style, title and textarea content only ends at its own closing tag.

`on` checks selectors synchronously. Each open element has two bit sets for selector prefixes that matched it
or any ancestor, so a child or descendant test takes one lookup. Only selectors that count siblings of the same
type need a table of tag names. Changes to a tag affect the output, while selectors continue to see the input.
The binding keeps callbacks and pending end-tag edits in the VM, awaits each handler and lets the output reader
set the pace. EOF, cancellation and errors release the parser. Cancelling also cancels the source and any active
content insertion. A thrown or rejected handler errors the output with the original exception.

One VM may have 16 active parsers. Each accepts 64 registrations, 16 KiB of selectors in total, 4 KiB per
selector, 64 compound steps and 8 levels of negation. A markup token may take 64 KiB, with up to 256 attributes.
The stack holds up to 256 open elements with a separate 64 KiB budget for names and sibling counters. Exceeding
a limit raises a `TypeError`. The tokenizer works on UTF-8 and does not transcode legacy encodings. It handles
common implied end tags but does not implement a browser's full tree repair for malformed markup.
The pinned workerd keeps a supplied `Content-Length` on the JavaScript response. BLADE removes it because the
transformed length is unknown. Both leave `Content-Type` unchanged.

## Hibernation

An object with nothing outstanding (no request, call, timer, stream or RPC handle, and no WebSocket taken with `accept()`) is
hibernated after ten idle seconds: its VM, memory included, is saved in its own SQLite file and dropped. It is saved as
its difference from the VM it was a copy of (`pkg/delta`), usually a few kilobytes. It names its program by hash instead of holding it. The next message resumes it without running the constructor. The first write afterwards
deletes the snapshot in the same transaction, so a crash can lose memory but never pair old memory with newer storage. A snapshot loads only in the
build and app that wrote it.

## Built-in objects

Caches, KV namespaces, D1 databases, R2 buckets, queues and cron triggers are Durable Objects too, with classes like `$KV` that
an app cannot name. They run in the same cells under the same limits, but from a program of their own
(`js/system/`), which holds no code of the app. The value in `env` is a client that calls them.

One `$Cron` keeps the next run for all Workers. With each trigger it keeps which Worker to call, so two Workers
can have the same trigger and one can retry while the other is done. A queue has at most one consumer among all
Workers. Its `$Queue` keeps each message in SQLite until acknowledged. A lease gives one attempt a
random id and a deadline. The turn records both, increments the attempt count and sets the alarm
before sending the batch. The alarm can dispatch several batches to different cells. While a Worker
runs, `$Queue` renews its batch's 30-second leases every 15 seconds. If the cell stops, the leases
expire 30 seconds after the last renewal. Only the current lease can acknowledge or retry a message.

For a pull consumer, front checks the bearer token and addresses the same object by queue name.
It drops the request headers before forwarding the body. The client sets the lease duration.
The alarm handles expiry even when nobody polls. It keeps an exhausted message until the dead letter
queue has stored its copy. A crash between the two writes can give that queue a duplicate.

All Workers may call `$Cache`. Each name has one object, shared by the app and its services, and `caches.default`
has one of its own. SQLite indexes a response by URL with and without its query. Only the request headers named
in `Vary` go into the entry. At 1 GiB or 50,000 responses the oldest entries go. A read checks expiry even if the alarm that drops old entries has yet to run.
Conditional requests and ranges are answered there, so only the bytes the caller needs cross the link.

A cached response body, a KV value or an R2 object part is a **blob**: its bytes in rows, written as they arrive. The name points to a
blob only once it is whole, in the turn that finishes it, so a crash or a broken upload never shows half a value. Blobs
that nothing names, old ones and unfinished ones, are deleted ten minutes later.

R2 expires multipart staging after seven days without a successful part upload. The alarm
removes expired uploads and orphaned part rows. Replaced, omitted and aborted parts are
eligible for immediate collection. Completion claims the selected blobs before yielding.
Alarm sweeps remove chunks in batches, retaining active writes and published objects.

R2 hashes the plaintext as it arrives, in slots of the VM that owns the bucket. A multipart upload with a checksum
reads the parts in order at completion. A mismatch leaves the old object in place. With `ssecKey`, each chunk is
sealed with AES-256-GCM before SQLite sees it. Its nonce and tag go with it. The object name, blob id and byte
offset are authenticated too. Offsets count plaintext, so a range read need only open the chunks it touches.
The bucket keeps the MD5 fingerprint of the key. Its VM is never snapshotted. The caller supplies the key for reads, including `head`, and
again when resuming an upload.

### Rate limits and analytics

One `$RateLimit` object per namespace serializes admission across cells. It keeps the counts in its
own memory, which survives hibernation, so a check writes nothing. Each key holds the counts of the
two buckets covering the sliding window, weighted by their overlap. Keys are limited to 1,024 bytes.
At most 65,536 keys are tracked; a full map drops the expired ones, then the least recently used,
and never refuses for want of room.

A `$Analytics` object owns each dataset. The binding snapshots blob bytes as base64 and validates
field counts and sizes before queuing an RPC with `waitUntil`. The actor keeps the latest 10,000
points, one JSON row per point. Delivery is best effort.
The version binding needs no actor. The linker hashes the linked module source, selected configuration
and WebAssembly bytes once and supplies the same metadata to all VMs of that Worker.

## Workflows

The linker gives each pair of script and workflow names a private actor class. The class name is
`$Workflow_` and the SHA-256 of the JSON pair, so it fits the same path and bucket rules as an object.
A workflow binding grants that class alone. An RPC carrying the binding or an instance delegates the class
through the same checked grants as an object stub. The owning Worker runs the actor with its own code,
bindings and outbound permissions. Only its locally bound workflow classes appear on `ctx.exports`.
The private class never enters the module's exports. Deployment uses the same config and linker as local startup.

Each instance id names one actor. Its SQLite file holds the input and status in key-value storage, a row per
step in `steps`, and a FIFO of `events` indexed by type. Creation and resumption set an immediate alarm.
An alarm starts the entrypoint at the top. Each step looks up its kind, name and occurrence, and replays
a completed result or a final failure. A callback records its attempt before starting. The usual turn and
outbox rules apply, so a call that escaped before a crash can have taken effect even if its answer is missing.

A sleep, backoff or event wait records its deadline once. A blocked step leaves its promise pending and
releases the alarm handler when no callback is running. The earliest deadline becomes the next alarm.
The VM can now hibernate. A matching event sent before the deadline wins even when the alarm runs late.
Consuming it and saving the result share a transaction. An event also wakes a waiting instance, while a
paused one only queues it. A new run after termination, deletion or explicit restart cannot receive results
from an old in-flight callback. A full restart clears the journal and queue. A partial restart retains the
journal prefix before the selected occurrence. Updating a step preserves its row id across attempts.
The row of a step that has a rollback handler also counts the handler's attempts. An unwind replays the
journal to recover the handlers, runs them in reverse order of the rows, and waits for a retry with the
alarm, so it goes on where it was after a crash. A status log provides subscription cursors. Pending observers wake on each transition without repeatedly polling the actor.

## Outbound fetch, sockets and Workers AI

A cell has no network. `fetch`, `new WebSocket` and `cloudflare:sockets` (also used by `node:net` and
`node:tls`) go to `egress`, a process with neither the app nor its data. Each HTTP hop and WebSocket handshake
checks `--allow-fetch`. A TCP socket checks `--allow-connect` for the requested port.

Both paths resolve A and AAAA records once and dial the checked addresses in resolver order, sharing the
connect timeout between them. A literal skips DNS. An explicit address or `localhost` can allow a private
destination. For every other rule, including an exact DNS name, the resolver drops non-public addresses
before dialing. It checks IPv4-mapped addresses against the IPv4 policy and excludes NAT64, transition,
documentation, local and multicast ranges. A redirect repeats these checks at the new host and port.
TLS verifies the original host against the system's certificates or those in `SSL_CERT_FILE`.

`egress` keeps up to four idle HTTP/1.1 connections per scheme, host, port, certificate ID and
operator endpoint flag, 64 in all. It closes the oldest idle one first. A connection is good for
30 seconds idle and one minute from lookup. Only a complete reply with no bytes left over permits
reuse. If the peer has closed before the first byte of the next reply, `egress` tries once on a
fresh connection. A live upload always starts on a fresh connection.
For Hyperdrive, keeper takes database URLs out of the secret bindings and sends them to `egress`
over the same private startup socket as client certificates. The cell gets the database name and kind.
Each invocation has its own synthetic host, IP and password. A socket opened by address and one
opened with `connect()` take the same path. The cell checks the ID against the sending Worker's
grants. Egress dials only the configured origin. The URL and its password stay out of VM snapshots.

For PostgreSQL, egress checks the synthetic password and conducts a separate startup with the origin.
It counts queries and Sync messages through ReadyForQuery, including across split reads. A close in
a transaction, with an answer due or partway through a message drops the socket. Only after
`DISCARD ALL` succeeds and the backend reports idle may another client use it. The reactor keeps
up to four idle connections per ID, 32 in all, for 30 seconds.

HTTPS offers ALPN `h2` and `http/1.1`. `pkg/egress/h2.blood` shares HTTP/2 sessions only within the
same host, port, certificate ID and private-address policy. Anonymous requests have a separate identity. A dialing reservation
keeps concurrent requests on one TLS connection. Workers drive the nonblocking connection under a short
pool lock, respect the peer's stream limit, and return stream window capacity as response chunks are read.
Uploads and decoded responses retain the existing wire credits. GOAWAY retries only streams above the
peer's last processed ID, before any response reaches the caller, with at most two retries and 8 MiB of upload replay.
Plain HTTP and servers that select HTTP/1.1 use the existing HTTP/1.1 client.
For HTTPS fallback, the ALPN connection closes before that client reconnects. The HTTP/1.1 result is cached for up to 60 seconds.

For `mtls_certificates`, keeper checks both canonical paths and opened inodes and validates the
client chain, key and clientAuth usage. A dedicated Unix socket delivers the PEM bytes to egress
at startup and closes. Neither front nor a cell inherits that socket. A cell checks the certificate
ID against the owning Worker's grant on each request. Egress selects that identity for HTTPS fetch,
WebSocket upgrades and binding TCP sockets. The socket reactor retains it through STARTTLS.
Certificate bindings refuse cleartext fetches, cross-origin redirects and TCP connections with TLS disabled.
TCP sockets still require `--allow-connect`.
After verifying the server Finished, the TLS client answers CertificateRequest with its chain and
a CertificateVerify signature using the TLS 1.3 client context and a mutually supported scheme.

A `send_email` service grant permits only email events. A one-use RPC callback lets the recipient
reply to the original Worker without a reverse service grant. The sender checks the envelope policy
and the receiver reconstructs a fresh stream over the original bytes. Forward and reply chains stop
after eight hops. For webhook delivery egress builds the POST to the operator's fixed URL and rejects redirects.

For `env.AI.run()`, `keeper` gives `egress` the URL from `--ai-endpoint` and, in its private environment, the bearer
token from `BLADE_AI_TOKEN`. The cell gets only the request format. `js/ai.ts` sends the JSON inputs, with the
model in the body for an OpenAI-compatible endpoint. The cell checks the sending VM's owning Worker for an
`ai` binding before forwarding any `ai` frame, even one the VM made itself. A binding with `ai.service` instead
uses ordinary service requests to that Worker and confers no AI network access.

`egress` builds a POST to the configured endpoint. For Workers AI REST it appends the model after checking each path
segment. It supplies the authorization header itself, accepts only selected extra headers, and refuses redirects.
A literal loopback address here grants no access through the ordinary fetch or socket allowlists. The same
credit and cancellation rules apply to AI response streams, including binary images and server-sent events.

A request goes out as soon as its head arrives. The thread that writes the body to the socket grants credit for
what it wrote. The sender derives `bodyLength` from the buffer or the stream. Both branches of a tee retain this
length. A body of known length goes with `Content-Length`, any other in chunks. The caller cannot change the
framing by setting a header. A short upload fails. Only the advertised bytes go on the socket.

When `fetch` takes a large buffer directly, the cell copies the bytes before the caller can change them.
This keeps a second copy out of the VM's 64 MiB heap. The cell holds at most 32 MiB of upload snapshots per VM.
Each hop reads the snapshot in pieces of up to 64 KiB under the usual stream credit. The call releases it when
it settles. Stopping the VM releases all its snapshots.

For a network request that follows redirects, `egress` keeps a copy of the upload until it passes 8 MiB.
A redirect that still needs that copy then fails. A redirect to GET or an early answer cancels the rest of the
upload. An abort also cancels the producer and rejects the caller with the signal's reason.

For a service or Durable Object, the calling VM follows redirects through the same binding and passes along `cf`.
It can resend a buffer. A redirect that requires replaying a stream fails. The `fetch_redirect_error` flag
enables `redirect: "error"` on both local and network requests. With `fetch_invalid_response_type_error`,
malformed HTTP responses reject with a `TypeError`.

A single `gzip` or `br` in `Content-Encoding` is decoded here, in pieces of at most 64 KiB, under the credit of the
answer. The program sees both `Content-Encoding` and the length as they came.

A socket is a `req` of the kind `tcp` with a stream to the server, and its answer has the stream from the server. One
thread of `egress` serves all sockets, at most 128, and each waits for no more than the credits of its streams. The frame
`starttls` stands between the last byte in the clear and the first for TLS; `egress` answers with the same frame in the
other stream. An object with an open socket stays in memory.

A client WebSocket starts connecting in its constructor. HTTP and HTTPS URLs map to WS and WSS by default.
The socket reactor offers the protocols and validates the server's choice before the VM fires `open`.
After that, `ws-msg` and `ws-close` frames name the socket as `net/ID`. Only a socket obtained from a
fetch upgrade or a pair needs `accept()`. Calling `send()` before `open` throws a `TypeError`, as in
workerd. Browsers throw an `InvalidStateError` instead.

## Binding sockets

A service or Durable Object stub's `connect(address, options)` sends a request to the same target as its
`fetch`. The cell checks the binding or a grant received with a delegated stub. The address is passed to the
handler as `localAddress`, and the caller sees it as `remoteAddress`. Neither end resolves it. These calls
work with network egress disabled.

The request and response each open a byte stream with independent credit. The VM registers the input stream
before it waits for an object's gate. It answers as soon as it finds a handler, so the caller can await
`opened` before writing. A missing handler rejects the connection. Once open, a handler error travels on the
response stream. Returning from the handler closes the socket. Immediate TLS throws, and a STARTTLS upgrade's
`opened` promise rejects.

## Alarms

At least once, with six retries. The retry is committed before the handler runs, so a handler that takes the process
down still backs off.

## Several nodes

With `--bucket`, one node owns an object at a time. Every change goes to the bucket. With `--confirm peers`
it may already count before that, once enough nodes have it on disk. The fleet processes do this over the links their fronts already have.

| Key | |
|---|---|
| `app.json` | The format, SHA-256 of the deployed and previous apps, number of services and revision |
| `apps/SHA256.bundle` | That app and all its services |
| `migrations.json` | Applied tags, their digests and any step in progress |
| `retired/CLASS` | A disk returning with old votes may find that class gone |
| `fleet.json` | The format, the current `secret`, and optionally `previous_secret` during rotation |
| `journal-id` | The name of this fleet's directory under `peer-wal`, fixed across secret changes |
| `nodes/NAME.json` | A node's lease and the digest of the app it runs. Every start makes a new name |
| `drained/NAME` | Everything that name voted for has reached the bucket |
| `cells/CLASS/ID/own.json` | The object's owner, its `epoch`, the epoch `base` that holds the database, its `voters` and whether it is `offered` to the next owner |
| `cells/CLASS/ID/ltx/eEPOCH/FROM-TO.ltx` | The database, as the pages that changes `FROM` to `TO` left |
| `wake/DUE-EPOCH-NUMBER-CLASS-ID` | A hint that the object has an alarm |

**The app.** `blade deploy` follows imports as a cell does, adds the assets, writes the files in order by Worker and name, then
puts the bundle in the bucket before it writes `app.json`. The fleet process looks there before the cells start and
every second and a half afterwards, on a thread of its own. It checks the digest and every relative path, writes the
files in an empty directory and renames it to `apps/SHA256` under the replicas directory. Only then does it replace
`apps/current`, the digest and the number of services. The first process checks both and refuses a link anywhere in
the tree. It binds just the app and each service into the cell, read-only.

`front` drains one cell at a time in shard order. Worker and service requests go to the others, or wait if there
is only one. Replies, stream credit and confirmations still reach the old cell. It ends when it has answered and
its writes count. What it waits for may be a call back to it, or one from a cell on another node that is being replaced too. So every
request says since when the client's request that led to it has been there (`since`), and the old cell gets those from before it
was to end. Of two cells that call each other the one that began first ends first. After ten seconds it is replaced anyway. The objects are taken over again as after a crash, so
a waiting request gets its `own` first. Only the next cell's `ready` lets the change go on. If it cannot start,
the cells tried go back to the previous app in reverse order. The fleet process keeps both directories until it
hears how that ended, then looks for the next change.

**A migration.** The deploy command conditionally replaces `app.json` with the target digest, a writer's
name and a deadline. Nodes register their leases before reading that pointer. A node that sees the fence
on joining withdraws its temporary lease and waits, then registers a fresh name. One already serving stops its cells, drains uploads and votes,
then rejoins. The writer waits out the leases and checks the receipts of the last voters before moving a
class. The same rule as for takeover tells it when every confirmed change is in the bucket.

The fence also holds the old pointer and the ETag of `migrations.json`. While that ETag still matches,
a refusal can restore the old app. The writer checks destinations, conditionally records the pending step
and copies each key before deleting it. Both calls require the source ETag. It moves the `wake/` hints too.
A repeat of the same deployment can replace an expired writer and finish what is left. Only the writer
holding the current fence can publish the app. Nodes check its history against `migrations.json` before
starting cells.

At startup and once an hour the first live node in lease key order looks for bundles and receipts
more than a day old. It keeps the current and previous bundles and every version a live lease names.
It reserves a revision of `app.json` by ETag before deleting bundles. A deploy that read the earlier
revision has to upload again. A receipt under `drained/` stays until the lease is gone and a full
pass over `own.json` finds the name in no voter list. Collection leaves `migrations.json` and
`retired/` alone.

**A write.** The turn commits to SQLite, whose log then holds the changed pages. The cell writes them to an LTX file,
keeps the turn's frames and sends `commit`. What it kept leaves when the fleet process says `durable`. There are two
ways to get there. Whichever finishes first counts.

- Upload the file, say `stored` and ask the bucket whether the object is still this node's (a `HEAD` and the ETag of
  `own.json`). One such check vouches for every change stored before it began.
- With `--confirm peers`, keep the file here and send it to the other voters. Each checks the change number and checksum, writes the file
  with the alarm time in its name, and syncs the file and directory before answering. With two or three voters all
  have to answer, with more a majority, in either case including the owner. The owner needs two seconds to spare
  on both clocks before it would stop. A file larger than a node frame goes by the bucket alone.

The first node with that option sets the format in `fleet.json` to 2, which keeps older versions out: they would take an
object over without asking the voters. Every node votes and answers, whether it has the option itself or not. Without it
the list of voters is empty.

The voters are the nodes with leases when the list was made, owner first. A change of that list takes a conditional
write of `own.json`, with everything that counted under the old one in the bucket first. Its `revision` goes up so a
late write cannot match an old ETag even if the same set of voters comes back. Until the lists agree the
bucket alone can confirm a write. Changes of one object are uploaded in order, at most sixteen behind the cell.
Each upload frees the copies in the voters' journals. When sixteen files have grown to one size, they become one.

**Taking over.** A node asked for an object that nobody owns, or whose owner's lease has expired, replaces `own.json`
on the condition that nobody else did, with the next epoch. It keeps `base` and its list of voters. Even if this node
dies too, whoever comes next still knows whose disks to ask.

Before listing the changes of `base`, it asks enough of those voters to hear from at least one of every possible
majority that could have confirmed a write. With three, one disk suffices since all three had to have the file.
The old owner's disk always suffices. A voter stops voting in that epoch before it answers. The new owner checks
the files it gets and puts them and their alarm hints in the bucket. Too few answers and it cannot serve the object.
Only then does it build the database. It copies it to its own epoch before adding to it, points `base` there and
deletes the older ones.

The journal in `replicas/peer-wal` stays when the other local copies go. The first node to create `journal-id`
uses the SHA-256 of the original secret, so disks from before rotation keep the same directory. Before joining
again, a node uploads what it still has for each object's `base` and leaves word under `drained/` for its old name.
That counts as its answer. A running node does the same for files that linger, so an alarm can be found even if
nobody calls the object.

Up to 32 MiB of changes, the new owner gets the files whole. Above that, the fleet process reads their headers
and the indexes at their ends. The last change to name a page says where to get it. Fleet makes a file of the right
size, fills in the first few pages and tells the cell it can start. It copies the changes between epochs in the
bucket itself. From then on it gets the pages from the new epoch.

Before SQLite reads a page it lacks, the cell asks fleet for it over the link. Fleet gets that page and up to 63
more with one range request, checks each frame and writes the pages in place. Between requests it fills in the rest
and checks each file's checksum. Until it finishes, new writes stay in SQLite's log, even across a close. SQLite
looks there first, so a page from the bucket can never take the place of a newer one.

**Leases** last 12 seconds. Every two seconds `fleet` starts a conditional renewal. Before the PUT it reads the
monotonic and wall clocks. On success it sends `front` both readings plus 10.5 seconds. A late reply cannot extend
an expired deadline. Each renewal includes a monotonic generation, so wall-clock rollback cannot repeat it.
Other nodes wait for an unchanged generation over a full lease interval on their own monotonic clock,
charging expiry at GET start so a delayed reply cannot hide a renewal. A new observer can need one lease
interval to establish expiry. [The verification suite](fleet-verification.md) records the assumptions and fault schedules.

`front` checks both clocks after each poll and before each socket write, including retries of buffered bytes.
If either deadline has passed, it closes the links without dispatching another turn or sending a queued reply.
This also covers reads served entirely from memory and a pause between a turn and its answer.

After a bucket error, uploads, compaction, page reads, and discovery retry with jitter. Only the lease thread
renews the lease. A failed listing leaves the voter set intact. Peer confirmations need a complete listing less than
6.5 seconds old and at least two seconds left on the owner's safe window and the other voters' leases.

**Finding an object.** A front process that doesn't know where an object is holds the frames for it and asks its fleet
process (`locate`). It remembers the answer until the object moves: a node that is asked for an object it does not have
finds it, passes the request on and tells the sender (`moved`). Links between nodes carry the same frames as those to
processes, once both ends have proven that they know the secret.

**Sharing the work.** About once a second each node tells the others how many objects it owns and how many
requests it has just seen. A node with at least two more objects than the lightest one gives it a quiet one.
If the counts differ by at most one, the owner compares the last two seconds of traffic. At 32 requests a
second or more, and over twice the other node's rate plus 16, it can send a busy object that accounts
for at most half the work. An object that just arrived or refused a move stays put for ten seconds. The front
holds requests as for a `locate`. The cell finishes the turn, hibernates the object and waits for the last upload.
A busy object or one with a WebSocket stays where it is. The owner replaces `own.json` by its ETag, naming the
recipient and the next epoch, and passes the waiting requests on. The recipient claims the offer once and brings
the object back as above.

**Alarms.** A hint is written before the change that sets an alarm, and deleted after the next one. Every node looks for
hints that are due and asks the object, wherever it is, which loads it. The object's own database has the truth.

**When something ends.** Without its fleet process a node owns nothing for certain, so the front process ends too.
Without a cell, the objects of that cell are taken over again from the bucket.

On a clean stop, `front` closes the public and node listeners. It sends HTTP/2 clients `GOAWAY` with
`NO_ERROR` and the last stream it accepted. Idle connections close once that frame is out. Earlier streams
have up to nine seconds to finish, including their uploads and any replies waiting for window credit.
Then `front` closes the remaining links to clients and nodes and sends `hibernate` to every cell.
Each cell saves its idle VMs as above while outstanding turns finish. It sends a
`commit` for each final change and waits for both `stored` and `durable`, even with peer confirmation.
`front` allows ten seconds in all, within the 12-second shutdown limit. Once all cells answer, it closes
the link to `fleet`. Fleet finishes the uploads, drains the journal, writes `drained/NAME`, and deletes the lease.
A forced stop or a VM that stays busy past the deadline can still lose unsaved memory.

## Watchdog

`front` pings each cell every second. A turn can begin just before a ping, so the watchdog allows a full
ping interval, the longest turn by the wall clock, and a second of overrun. That is 4.5 seconds by default.
Raising `--max-cpu-ms` extends the allowance by the same amount. A silent cell is killed and replaced
and whatever was waiting for it gets an error.

## Frames

A frame is a `u32` length of the rest, a `u32` length of the head (both big-endian), the head as a JSON object, and the
payload, which is the rest. A frame is at most 1 MiB + 64 KiB. `wire.blood` has the codec.

`t` in the head is the type. Unknown types and malformed frames close the link. A program can choose much of a head by
calling the host functions directly, so a cell only guarantees numbers, types and the identity in `ws` names; `front`
refuses any other nonsense at the expense of that program alone.

### Lifecycle

| `t` | From | Fields |
|---|---|---|
| `ready` | cell, egress, fleet | Requests can come. From `fleet` with `node`, the key ring, and both lease deadlines |
| `lease` | fleet to front | `until_ms` on the monotonic clock and `until_wall_ms` on the wall clock |
| `keys` | fleet to front | `secret` and optional `previous_secret` for new connections |
| `hibernate`, `hibernated` | front to cell, then back | Save awake objects and wait for their uploads before shutdown |
| `failed` | cell, fleet | `message`: why the app cannot start. The process then exits |
| `deployed` | fleet | `sha256` of the app ready on disk |
| `drain` | front to cell | Finish outstanding work, then say `drained` |
| `drained` | cell to front | Nothing is outstanding. It is ignored if a request is on its way |
| `leave` | front to cell | End. Nothing more comes |
| `applied`, `rejected` | front to fleet | All cells have started, on the new app or back on the last one |
| `ping`, `pong` | front, then back | To fleet, `turns` and a sample of counts by object in the payload |

A process ends when its link closes. Without a bucket a cell first hibernates what it can.

### Requests

| `t` | Fields | Payload |
|---|---|---|
| `req` | `id`, `to`, `kind`, and per kind below | Body |
| `res` | `id`, then either `error: {name, message}` or per kind below | Body |

The sender of a `req` picks `id`, unique among its own unanswered requests on that link. Each direction of a link has
its own numbers. `front` gives a request it passes on an id of its own. In a fleet `since` is the time of day, in ms, at which the
client's request came that led to this one.

`to` is `"ingress"`, `"worker"`, `"service:<name>"`, `"net"`, `"cap"` or `{cls, obj, name}`: the class, the hex id, and the name the id was
made from or `null`. A call through `ctx.exports` goes to the Worker of the calling VM, also from one of its objects.

A request to a Worker may carry `props`, a structured clone. The binding takes a copy when it is made, and every
call gets a fresh copy as `ctx.props`, or an empty object without it.

| `kind` | `req` fields | `res` fields |
|---|---|---|
| `http` | `url`, `method`, `headers` as `[[name, value]]`, `body`, optional `bodyLength`, `redirect`, `cf`, `entrypoint` | `status`, `headers`, `body`, optional `bodyLength`, `length`, `ws` with status 101 |
| `connect` | `host`, `port`, `body` stream, optional `entrypoint` on a binding | `body` stream |
| `tcp` | `to` is `"net"`, `host`, `port`, `secure`, `allowHalfOpen`, `body` stream | `remoteAddress`, `body` stream |
| `ws` | `to` is `"net"`, `url`, `headers` | `status`, `headers`, `ws`, `protocol` |
| `ai` | `to` is `"net"`, `model`, `headers`, `body` | as for `http` |
| `rpc` | `method`, optional `entrypoint`, `get` for a read, `pipeline` for a chain. The payload is the encoded argument list or pipeline, in `body` over 1 MiB | the encoded value or pipeline answers, likewise |
| `cap-rpc` | `to` is `"cap"`, `cap` the handle, `method` the name or `null` to call the function itself, `get` to read a property | as for `rpc` |
| `scheduled` | optional `entrypoint`; payload: `[cron, scheduledTime]` | `undefined` |
| `queue` | optional `entrypoint`, payload `[queue, messages]` from a service binding | the handler's acknowledgements and retries |
| `event` | `method`: `"queue"` or `"scheduled"`; payload as for `rpc`. Only from `$Queue` or `$Cron`, to `"worker"` or `"service:<name>"` | as for `rpc` |
| `event` | `method` is `"tail"`, payload is one JSON trace. Only from the cell itself | empty |

HTTP field values in a JSON head use one Unicode code point per octet. Both `front` and `egress` map the
bytes 0x80 through 0xFF to U+0080 through U+00FF, even when two bytes form a valid UTF-8 sequence. They
reverse the mapping and validate the resulting bytes before writing a field to a socket.

Reading a property on an RPC stub builds a path. Calling it creates a callable promise and schedules
a send for the next microtask. Awaiting a path asks for its value. Before the send, a call can use
an earlier result as its receiver or as an argument. For example, `stub.makeCounter(10).add(5).value`
takes one subrequest. A separate call on the same stub can run independently.

For a chain, `pipeline: true` on an `rpc` or `cap-rpc` request changes the argument list to a list of steps.
Each step has an `on` index (−1 for the original receiver), ordered `get` and `call` operations, and
`refs` pairs of argument position and earlier result index. Both kinds of index can only refer back.
The receiver runs the steps in order, awaiting each result before using it. A failure propagates to
dependent steps. Other branches still get their answers. A pending argument from another destination
resolves before that request leaves. The switch and cell route the single request as usual.

The response has one row per step. Each row gives an error, a duplicate of an earlier handle, or the
encoded value and the ends of its slices of `streams` and `caps`. Each answer can release its own
attachments. An intermediate data object can stay behind a function handle. A later use of the original
promise can still read it without running the method twice. Unclaimed handles go back at the end of
the invocation, including its `waitUntil` work. With `rpc_dispose_cancels_call`, disposing a pending
promise rejects it with `AbortError`. A canceled call can be omitted before the send, and a late
answer gives back its attachments.

A stub of an object travels as its address, one of a service as the Worker, entrypoint and copy of its props.
A Worker can only send to what its config binds, so `grants` says what the stubs in the payload lead to: the Workers, or
`class:` and a name. The sender's cell passes that on only if the sender may go there itself. The receiver may from then
on, and its hibernated memory keeps it.
A function or an instance of `RpcTarget` stays in the VM that made it. What goes in the `req` or `res` is a handle
in `caps`, a list of at most 32. The value in the payload says where in the list to look.

Each `front` gives the handle a number of its own and keeps the way back. A call on it takes that way, even between
nodes. Only the receiver can make one. This reaches the very cell a Worker ran in, and there the high bits of the
number name the VM, as for a stream. Even another VM of the same object cannot take its place.

The receiver gives the handle back with `cap-release` and its number in `cap`. For an argument this is when the call
ends, for an answer when the program calls `[Symbol.dispose]()`, also by way of `using`. A `dup()` keeps a share of
its own. Until the last share goes back the VM stays in memory. If it dies, `cap-end` with the same field tells the
receiver. A link that breaks does both for everything that passed through it.

### Bodies and streams

`body` is absent for no body, `true` when the payload is the whole body, or a stream number when the body follows.
The sender of the body picks the number, unique among its own open streams on that link, each direction again having
its own numbers.

An RPC argument or answer can itself hold streams, also as the bodies of `Request` and `Response`. Their numbers go
in `streams`, up to 32, beside `body` even when the value is large enough to need a stream of its own. As with `caps`,
the payload names each by its place in the list. Each has its own credit. Bytes go as they are. In a stream of
values each chunk is a structured clone with its length in bytes first, a big-endian `u32`. A set high bit means
the chunk is the bytes of a `Uint8Array` instead.

| `t` | From | Fields | Meaning |
|---|---|---|---|
| `data` | body's sender | `sid` | The payload, 1 byte to 64 KiB, is the next piece |
| `starttls` | either end of a socket | `sid`, `serverName` | From here on the stream is inside TLS |
| `end` | body's sender | `sid`, `error`: message, if it broke off | No more pieces |
| `credit` | body's receiver | `sid`, `bytes` | That many more bytes may be sent |
| `cancel` | body's receiver | `sid`, optional `reason` | Nobody reads the rest; send nothing more, not even `end` |

An asset gives the length even for a stream and for `HEAD`. The front process counts the bytes itself. Too few or
too many end the connection, and it writes no byte past the promised length.

A stream starts with a credit of 256 KiB. The receiver grants more as it consumes. A sender that exceeds it has its
stream broken off. One that has less credit than its next piece needs waits, rather than send part of it: otherwise
credit would come back in ever smaller amounts.

### WebSockets

A program takes a socket by answering an upgrade request with status 101 and a `WebSocket` whose other end it keeps.
The VM that keeps it is the **owner**. `ws` names the socket: `"<cls>/<obj>/<n>"` for an object's, `"@/<shard>/<n>"`
for a worker's. The name can pass through other VMs in their own `res`, and `front` binds the connection to it when
the 101 reaches the client.

| `t` | From | Fields | Payload |
|---|---|---|---|
| `ws-open` | front | `ws` | |
| `ws-msg` | either | `ws`, `text`: boolean | A whole message, at most 1 MiB |
| `ws-close` | either | `ws`, `code`, `reason` | |

The owner sends nothing before `ws-open`. After a `ws-close` in either direction the name is dead. A frame for an object
that isn't loaded loads it. `front` answers protocol pings itself. When an owner's cell dies, its sockets are closed
with 1012.

### Fleet

An object is named by `cls` and `obj` here. For a database that is still coming, `here` and `own` also give its
`pages`, their `size` in bytes and the number `ready` from the start.

| `t` | From, to | Fields | Meaning |
|---|---|---|---|
| `locate` | front, fleet | object, `port` | Where is it? `port` comes back in the answer |
| `here` | fleet, front | object, `port`, `epoch`, `last` | On this node, since `epoch`, with the changes up to `last` |
| `there` | fleet, front | object, `port`, `node`, `address` | On that node |
| `nowhere` | fleet, front | object, `port` | It could not be found out |
| `own` | front, cell | object, `epoch`, `last` | The cell has the object now. Comes before any other frame for it |
| `hydrate` | cell, fleet | object, `epoch`, `page` | SQLite needs this page |
| `hydrated` | fleet, cell | object, `epoch`, `page`, `last` | Pages `page` through `last` are on disk |
| `complete` | fleet, cell | object, `epoch` | The database is all here. SQLite may checkpoint again |
| `commit` | cell, fleet | object, `epoch`, `number`, `alarm` | Change `number` is in its file. The alarm is due then, or `null` |
| `stored` | fleet, cell | object, `epoch`, `number` | The bucket has the changes up to that one. The next can follow |
| `durable` | fleet, cell | object, `epoch`, `number` | The changes through this one count. May precede `stored` |
| `peer-ltx` | fleet, fleet | object, `epoch`, `number`, `alarm` | Keep this change. Its LTX file is the payload |
| `peer-ack` | fleet, fleet | object, `epoch`, `number` | It is on this disk |
| `peer-prune` | fleet, fleet | object, `epoch`, `number`, `alarm` | The bucket has the file. Drop it |
| `peer-query` | fleet, fleet | object, `epoch`, `ticket` | Stop voting in this epoch and send what remains |
| `peer-have` | fleet, fleet | object, `epoch`, `ticket`, `number`, `alarm` | One file as for `peer-ltx`. A final frame gives the `count` instead |
| `peer-load` | fleet, fleet | `objects`, `turns`, `moving` | Objects here, requests per second and whether one is moving |
| `quiesce` | fleet, front, cell | object, `epoch`, `port` | Hold new requests at this port and close the object |
| `quiet`, `busy` | cell, front, fleet | object, `epoch`, `port` | Closed through `number`, or leave it here |
| `handover` | fleet, front | object, `epoch`, `port`, `node`, `address` | Send what waited to the new owner |
| `peer-handover` | front, front | object | Claim the offer in the bucket |
| `lost` | either way | object, `epoch` | The object is not this node's any more |
| `forget` | front, fleet | `shard` | That cell has ended |
| `moved` | front, another front | object | It is not on this node; look again next time |

A `req` of the `kind` `wake` loads an object. Its `res` has `alarm`, when the object's alarm is due.

Between nodes, the listener sends `challenge` with an ephemeral X25519 public `key` and a `kid`, the SHA-256
of its current secret as lowercase hex. The dialer uses that secret if it has it, or offers its current one.
Its `join` carries its name as `node`, its ephemeral `key`, the selected `kid`, and a `proof`. The listener can
verify the proof with either key during rotation. A `welcome` with the listener's proof ends the greeting. From the
fleet's secret and the X25519 shared secret, HKDF-SHA256 derives each side's proof and a pair of directional
AES-256-GCM keys; every frame after `welcome` travels as a length-prefixed AES-256-GCM record with a monotonic sequence
nonce. Until then, a frame longer than 1 KB ends the connection.

## Source

A package's `caps` list the access to the system (`.Fs`, `.Net` and so on) that it may open for itself, and the compiler
refuses the rest. Access that a caller passes on is not limited by it, but shows in a function's `needs`.

| Path | |
|---|---|
| `pkg/blade` | The binary: its command line, which process it is, and in `bundle.blood` the call to esbuild |
| `pkg/config` | Reads and checks `wrangler.json` |
| `pkg/wire` | Frames, and the names of objects in them. No capabilities |
| `pkg/keeper` | `keeper.blood` starting, replacing and ending processes, `spawn.blood` and `seccomp.blood` jails, `data.blood` the data directory |
| `pkg/handover` | Open descriptors for other processes. A few lines of C, the only ones, for what Blood's library lacks |
| `pkg/front` | `front.blood` main loop, `client.blood` HTTP and WebSocket connections, `switch.blood` routing, `process.blood` the other processes; for several nodes `routes.blood` where objects are, `nodes.blood` and `fleet.blood` the links to other nodes |
| `pkg/cell` | `cell.blood` main loop and turns, `clock.blood` the time a turn has, `vm.blood` a VM's limits and host functions, `app.blood` loading an app, `modules.blood` its imports, `loader.blood` the dynamic Worker VMs, `assets.blood`, `replicate.blood` waiting for confirmation |
| `pkg/fleet` | `fleet.blood` the link and the threads, `apps.blood` deployments, `bundle.blood` their format, `objects.blood` one job after another per object, `replica.blood` taking over, committing and merging, `lease.blood`, `keys.blood` key rotation, `peers.blood` votes, `journal.blood`, `recovery.blood`, `balance.blood` moving objects, `wake.blood` alarms, `sweep.blood` deleting, `records.blood` what the bucket holds |
| `pkg/bucket` | An S3 client, on connections that it keeps |
| `pkg/rewriter` | The tokenizer and selectors of `HTMLRewriter`. No capabilities |
| `pkg/delta` | Bytes as their differences from others |
| `pkg/ltx` | Reading and writing LTX files. No capabilities |
| `pkg/storage` | An object's SQLite file, with its alarm and snapshot. `capture.blood` takes changes out of SQLite's log |
| `pkg/egress` | `egress.blood` the link and the threads, `fetch.blood` one request, `pool.blood` idle connections, `ai.blood` authenticated inference, `tcp.blood` the sockets, `hosts.blood` which hosts and addresses are allowed |
| `js/` | What BLADE adds to Bless's runtime: requests, sockets, storage and bindings, and in `js/system/` the built-in objects. `scripts/js.sh` puts both together and embeds them in `pkg/cell` |
| `vendor/` | `bsqlite`, `http` and `tls` of Blood, which we patch. Not in the repository: `scripts/deps.sh` fetches them and applies `patches/`, where each patch says why it is needed. [Bless](https://github.com/ryuzcorp/bless), the JavaScript engine with the web's interfaces, `Intl` and the `node:` modules, is a dependency: `scripts/use-bless.sh` sets its release |
| `tests/` | `e2e.sh` runs the parts in `e2e/`, all at once: `apps/` are programs that check themselves, `fleet.py` runs several nodes on `fleet/s3.py`, an S3 server in memory, `escape.py` tries to leave the jails, `npm/` uses packages from npm, `workerd/` runs the same programs on workerd and compares the answers, `node/` does so for the `node:` modules, on Node too, `intl/` asks workerd and BLADE random questions about `Intl`, and `sql/` compares random queries with SQLite |
