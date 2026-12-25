# Architecture

```mermaid
flowchart LR
  C[Clients] <--> F[front]
  F <--> S0[cell 0]
  F <--> S1[cell 1]
  F <--> N[egress]
  F <--> L[fleet]
  F <--> O[front of another node]
  L <--> B[(S3 bucket)]
  N <--> I[Internet]
  S0 --> D[(one SQLite file per object)]
  S1 --> D
```

Five kinds of process, all the same binary. They talk only through **links**: Unix sockets that carry the frames below.

| Process | Runs | Can reach |
|---|---|---|
| `blade serve` | Starts the others and ends them. Reads nothing from clients or programs | Everything the user can |
| `front` | No program code. Serves HTTP and WebSockets, routes frames, watches the others | Its sockets. With a bucket, the network too, for the other nodes |
| `cell` | Every VM of its shard | Its link, the app (read-only), its partitions' directories |
| `egress` | Outbound `fetch` and sockets, only when a host is allowed | Its link and the network |
| `fleet` | Everything about the bucket, only when there is one | Its link, the data directory and the network |

Each but the first runs in a jail that `bwrap` makes, as its only process: no files but the binary and what the table
says, no `/proc`, no capabilities, and no network of the machine unless it needs one. `seccomp.blood` lists the system
calls that each role may make. Any other ends the process: nothing in the jail can start a process, open a kind of socket
that the role has no use for, or reach the parts of the kernel where most of its holes were. A released binary is static,
so its jail holds no library, and nothing in it may make memory executable, though a cell and `fleet` could still write a
program into the data directory and become it, under the same list. `egress` and `fleet` start threads, and set the most
that they may have (`RLIMIT_NPROC`) before they read anything. That works from Linux 5.14 on, which counts them per jail;
an older one would count all processes of the user. No file may grow far beyond the largest object (`RLIMIT_FSIZE`), but
nothing stops a cell that was taken over from writing many files. `tests/escape.py` tries to get out.

A process gets its link as an open descriptor when it starts, and can neither find nor open another one. The first
process (`pkg/keeper`) opens the sockets that `front` listens on, makes the links, and sends `front` its ends of them. All
that `front` can say in return is a byte at a time, to start or replace processes, say that it serves or how a deployment ended.
The bucket's credentials go from the first process to `fleet`, past `front`.

When `front` ends everything ends. The cells see their links close and hibernate their objects, `fleet` uploads what
is left, and whatever still runs after 12 seconds is killed. `SIGINT` and `SIGTERM` do the same; a second one kills at
once. When the first process is killed, the kernel kills the others, even one that hangs (`--die-with-parent`). That
costs the memory of the objects that were awake, but nothing that was confirmed, and the data directory is free for the
next start.

In a cell `/data` holds only the partitions it owns, bound to `/data/part-0` through `/data/part-f`.
The app and services are always at `/app` and `/services/N`, even when they came from the bucket. A link where one of blade's own
directories should be is refused: it may have come with the app. The jails write errors to the terminal, but cannot read it.

Trust runs one way. `blade serve` does not trust `front`, `front` treats every frame as hostile input, `cell` treats every host call as hostile input, and
nothing in JavaScript is a security boundary.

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

## Turns

A cell is single-threaded and runs one **turn** at a time: it delivers one message to one VM and lets every microtask
settle. A turn has a second of time and the VM has 64 MB of memory. An `await` on anything outside the VM ends the
turn, and other events run meanwhile, in the same object too.

Nothing interrupts a call from the VM into Blood, so the long ones limit themselves: an SQL statement ends 0.9 seconds
after its turn began, and a regular expression after a number of steps. Both throw. For what is left there is the watchdog.

What a turn did leaves the cell only when it succeeded:

1. The turn runs. Its storage writes are in one open transaction, its frames wait in an outbox.
2. The transaction commits.
3. The outbox is sent.

Before a write that may need space, `storage.blood` compares the size of the object with `--max-object-bytes`, and what
all objects of the cell have on the disk, as of their last commits, with the cell's part of `--max-data-bytes`. The one
statement that passes the limit is still taken, up to 8 MB beyond it. There the database itself stops growing, which
costs the event all it wrote.

A turn that hits a limit is rolled back and its outbox dropped. Its VM is destroyed, and every request the VM still
owed an answer gets an error.

The time of day stands still within a turn, as on Cloudflare: a program that can time its own work can learn what
caches hold. A turn's time limit uses another clock.

## Programs and VMs

The top level of a program, with the runtime before it, runs once per cell and program. Every VM starts as a copy of
the VM that ran it, which costs about a millisecond. So the top level cannot do I/O, set timers or get random values:
its result is everyone's. The compiled program and the strings that exist then are not copied: a cell runs one VM at a
time and lends it both for that turn. Neither ever changes, so a VM holds, collects and saves only the strings it made
itself.

If the app has esbuild, `blade serve` bundles it into `DATA/.bundle` first and the cells run that. esbuild is a program
that came with the app, so it has a jail too: the project read-only and without the data, no network, and an empty
environment. It can write only to an empty directory made for it, and from there BLADE takes `worker.js` and `.wasm` files,
no links and nothing larger than 16 MiB, once every process of the jail has ended.

## WebAssembly

Bless's `pkg/wasm` checks the `.wasm` files an app imports when a cell starts, and a bad one keeps `blade` from starting, like a
syntax error. It turns them into code for an interpreter. Compiled modules never change: they are beside the program,
and lent with it. A module in the heap of a VM is a number, and the program's build covers the bytes.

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
carries the context of the code that made it. An event starts without one.

The web's streams, `URLPattern`, `structuredClone` and the message ports are in Bless's library, in Blood, which follows the standard's
algorithms step by step; what only Workers have is there too. The engine's `URL` follows the standard's parser, and the official tests
of the web (`tests/wpt/`) judge all of it.

`crypto.subtle` is in two halves, both in Bless: `js/keys.ts` and `js/subtle.ts` know keys, formats and which error comes
when, and `pkg/crypto` computes. What Blood's library lacks is there: AES by blocks, without tables that a key could be read from by
timing, and what RSA puts around a message. RSA itself is Blood's, from the inside of its `tls` (`pkg/rsa`).

`node:stream` follows Node's own algorithm, because packages count on the order of its events, but `process.nextTick` is
a microtask, as in workerd. `tests/node/` compares that order on Node, workerd and BLADE.

A `CompressionStream`, and a stream of `node:zlib`, has its state outside the VM, in a table that belongs to it. A call decodes at most 64 KiB and the
reader sets the pace, so what expands to gigabytes costs no more than what is read. The state does not hibernate: a
stream that was open then fails.

## Hibernation

An object with nothing outstanding (no request, call, timer or stream, and no WebSocket taken with `accept()`) is
hibernated after ten idle seconds: its VM, memory included, is saved in its own SQLite file and dropped. It is saved as
its difference from the VM it was a copy of (`pkg/delta`), usually a few kilobytes. The next message resumes it without running the constructor. The first write afterwards
deletes the snapshot in the same transaction, so a crash can lose memory but never pair old memory with newer storage. A snapshot loads only in the
build and app that wrote it.

## Built-in objects

KV namespaces, D1 databases, R2 buckets, queues and cron triggers are Durable Objects too, with classes like `$KV` that
an app cannot name. They run in the same cells under the same limits, but from a program of their own
(`js/system/`), which holds no code of the app. The value in `env` is a client that calls them.

A value or object that KV and R2 keep is a **blob**: its bytes in rows, written as they arrive. The name points to a
blob only once it is whole, in the turn that finishes it, so a crash or a broken upload never shows half a value. Blobs
that nothing names, old ones and unfinished ones, are deleted ten minutes later.

## Outbound fetch and sockets

A cell has no network, so `fetch`, `new WebSocket` and `cloudflare:sockets`, with `node:net` and `node:tls` on top of it, go to `egress`, a
process with neither the app nor its data. It connects only to the hosts that `--allow-fetch` and the hosts and ports that
`--allow-connect` name, and checks every address it resolved: `*` never covers private, loopback or link-local ones. It
checks redirects the same way. TLS is always verified, against the system's certificates or those in `SSL_CERT_FILE`.

A socket is a `req` of the kind `tcp` with a stream to the server, and its answer has the stream from the server. One
thread of `egress` serves all sockets, at most 128, and each waits for no more than the credits of its streams. The frame
`starttls` stands between the last byte in the clear and the first for TLS; `egress` answers with the same frame in the
other stream. An object with an open socket stays in memory.

An outgoing WebSocket is dialled under the rules of `fetch`. After that `egress` is to the cell what `front` is for an
incoming one: messages are `ws-msg` and `ws-close` frames, for a socket with the name `net/ID`. There are at most 32, each
with its own thread, and one that does not take 256 messages in time is closed.

## Alarms

At least once, with six retries. The retry is committed before the handler runs, so a handler that takes the process
down still backs off.

## Several nodes

With `--bucket`, everything an object has is in the bucket, and a node's disk only holds copies. One node owns an object
at a time. `fleet.blood` and the files around it do this; Cello's bucket mode is the model.

| Key | |
|---|---|
| `app.json` | The format, SHA-256 of the deployed app and number of services |
| `apps/SHA256.bundle` | That app and all its services |
| `fleet.json` | The format of all this, and the secret that nodes prove to each other |
| `nodes/NAME.json` | A node's lease, which it renews. Every start of a node makes a new name |
| `cells/CLASS/ID/own.json` | The object's owner: `node`, `epoch`, and `base`, the epoch whose changes are the database |
| `cells/CLASS/ID/ltx/eEPOCH/FROM-TO.ltx` | The database: the pages that the changes `FROM` to `TO` left |
| `wake/DUE-EPOCH-NUMBER-CLASS-ID` | A hint that the object has an alarm |

**The app.** `blade deploy` follows imports as a cell does, writes the files in order by Worker and name, then
puts the bundle in the bucket before it writes `app.json`. The fleet process looks there before the cells start and
every second and a half afterwards, on a thread of its own. It checks the digest and every relative path, writes the
files in an empty directory and renames it to `apps/SHA256` under the replicas directory. Only then does it replace
`apps/current`, the digest and the number of services. The first process checks both and refuses a link anywhere in
the tree. It binds just the app and each service into the cell, read-only.

`front` drains one cell at a time in shard order. Worker and service requests go to the others, or wait if there
is only one. Replies, stream credit and confirmations still reach the old cell. It ends when it has answered and
its writes count. After ten seconds it is replaced anyway. The objects are taken over again as after a crash, so
a waiting request gets its `own` first. Only the next cell's `ready` lets the change go on. If it cannot start,
the cells tried go back to the previous app in reverse order. The fleet process keeps both directories until it
hears how that ended, then looks for the next change.

**A write.** The turn commits to SQLite, whose log then holds the changed pages. The cell writes them to an LTX file,
keeps the turn's frames and sends `commit`. The fleet process uploads the file and says `stored`. Then it asks the bucket
whether `own.json` has changed (a `HEAD` and its ETag) and, if the object is still its own, says `durable`; then the
frames leave. Changes of one object are uploaded one at a time, and what is committed meanwhile goes with the next, but
the next need not wait for the last one's check. A check vouches for every change that was stored before it began, so
one check often serves several. When sixteen files have grown to one size, they become one.

**Taking over.** A node asked for an object that nobody owns, or whose owner's lease has expired, replaces `own.json` on
the condition that nobody else did, with the next epoch. Only then does it list the changes of `base` and build the
database. So whatever the old owner uploaded before that is found, and whatever it uploads later it cannot confirm. The
new owner copies the database to its own epoch before it adds to it, points `base` there and deletes the older ones.

**Leases** only decide when others may try. A node that cannot renew its lease ends a second and a half before it
expires, by the monotonic and by the wall clock. Writes stay correct whatever clocks do. Reads do not wait for the
bucket, so a node that was frozen past its lease can answer some from old state in the moment before it ends.

**Finding an object.** A front process that doesn't know where an object is holds the frames for it and asks its fleet
process (`locate`). It remembers the answer until the object moves: a node that is asked for an object it does not have
finds it, passes the request on and tells the sender (`moved`). Links between nodes carry the same frames as those to
processes, once both ends have proven that they know the secret.

**Alarms.** A hint is written before the change that sets an alarm, and deleted after the next one. Every node looks for
hints that are due and asks the object, wherever it is, which loads it. The object's own database has the truth.

**When something ends.** Without its fleet process a node owns nothing for certain, so the front process ends too.
Without a cell, the objects of that cell are taken over again from the bucket. A node that stops finishes its uploads
and deletes its lease, so nobody waits for it to expire. Unlike with one node, objects in memory are not saved then.

## Watchdog

`front` pings each cell every second. A cell answers between turns, so one that is silent for three seconds is stuck
inside something the VM can't interrupt. It is killed and replaced; whatever was waiting for it gets an error.

## Frames

A frame is a `u32` length of the rest, a `u32` length of the head (both big-endian), the head as a JSON object, and the
payload, which is the rest. A frame is at most 1 MiB + 64 KiB. `wire.blood` has the codec.

`t` in the head is the type. Unknown types and malformed frames close the link. A program can choose much of a head by
calling the host functions directly, so a cell only guarantees numbers, types and the identity in `ws` names; `front`
refuses any other nonsense at the expense of that program alone.

### Lifecycle

| `t` | From | Fields |
|---|---|---|
| `ready` | cell, egress, fleet | Requests can come. From `fleet` with the node's name as `node` and the fleet's `secret` |
| `failed` | cell, fleet | `message`: why the app cannot start. The process then exits |
| `deployed` | fleet | `sha256` of the app ready on disk |
| `drain` | front to cell | Finish outstanding work and end |
| `applied`, `rejected` | front to fleet | All cells have started, on the new app or back on the last one |
| `ping`, `pong` | front, then back | |

A process ends when its link closes. Without a bucket a cell first hibernates what it can.

### Requests

| `t` | Fields | Payload |
|---|---|---|
| `req` | `id`, `to`, `kind`, and per kind below | Body |
| `res` | `id`, then either `error: {name, message}` or per kind below | Body |

The sender of a `req` picks `id`, unique among its own unanswered requests on that link. Each direction of a link has
its own numbers. `front` gives a request it passes on an id of its own.

`to` is `"worker"`, `"service:<name>"`, `"net"` or `{cls, obj, name}`: the class, the hex id, and the name the id was
made from or `null`.

| `kind` | `req` fields | `res` fields |
|---|---|---|
| `http` | `url`, `method`, `headers`: `[[name, value]]`, `body`, optional `entrypoint` | `status`, `headers`, `body`, `ws` with status 101 |
| `rpc` | `method`, optional `entrypoint`; payload: the encoded argument list, or `body` when it is over 1 MiB | the encoded value, likewise |
| `scheduled` | optional `entrypoint`; payload: `[cron, scheduledTime]` | `undefined` |
| `event` | `method`: `"queue"` or `"scheduled"`; payload as for `rpc`. Only to `"worker"`, only from a built-in class | as for `rpc` |

### Bodies and streams

`body` is absent for no body, `true` when the payload is the whole body, or a stream number when the body follows.
The sender of the body picks the number, unique among its own open streams on that link, each direction again having
its own numbers.

| `t` | From | Fields | Meaning |
|---|---|---|---|
| `data` | body's sender | `sid` | The payload, 1 byte to 64 KiB, is the next piece |
| `starttls` | either end of a socket | `sid`, `serverName` | From here on the stream is inside TLS |
| `end` | body's sender | `sid`, `error`: message, if it broke off | No more pieces |
| `credit` | body's receiver | `sid`, `bytes` | That many more bytes may be sent |
| `cancel` | body's receiver | `sid` | Nobody reads the rest; send nothing more, not even `end` |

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

An object is named by `cls` and `obj` here.

| `t` | From, to | Fields | Meaning |
|---|---|---|---|
| `locate` | front, fleet | object, `port` | Where is it? `port` comes back in the answer |
| `here` | fleet, front | object, `port`, `epoch`, `last` | On this node, since `epoch`, with the changes up to `last` |
| `there` | fleet, front | object, `port`, `node`, `address` | On that node |
| `nowhere` | fleet, front | object, `port` | It could not be found out |
| `own` | front, cell | object, `epoch`, `last` | The cell has the object now. Comes before any other frame for it |
| `commit` | cell, fleet | object, `epoch`, `number`, `alarm` | Change `number` is in its file. The alarm is due then, or `null` |
| `stored` | fleet, cell | object, `epoch`, `number` | The bucket has the changes up to that one. The next can follow |
| `durable` | fleet, cell | object, `epoch`, `number` | They count: the node still owned the object after that |
| `lost` | either way | object, `epoch` | The object is not this node's any more |
| `forget` | front, fleet | `shard` | That cell has ended |
| `moved` | front, another front | object | It is not on this node; look again next time |

A `req` of the `kind` `wake` loads an object. Its `res` has `alarm`, when the object's alarm is due.

Between nodes, the one that was dialed sends `challenge` with an ephemeral X25519 public `key`. The other answers with
`join`: its name as `node`, its own ephemeral `key` and a `proof`. `welcome` with a `proof` ends the greeting. From the
fleet's secret and the X25519 shared secret, HKDF-SHA256 derives each side's proof and a pair of directional
AES-256-GCM keys; every frame after `welcome` travels as a length-prefixed AES-256-GCM record with a monotonic sequence
nonce. Until then, a frame longer than 1 KB ends the connection.

## Source

A package's `caps` list the access to the system (`.Fs`, `.Net` and so on) that it may open for itself, and the compiler
refuses the rest. Access that a caller passes on is not limited by it, but shows in a function's `needs`.

```mermaid
flowchart TD
  blade --> keeper
  blade --> front
  blade --> cell
  blade --> egress
  blade --> fleet
  keeper --> handover
  front --> handover
  keeper --> wire
  front --> wire
  cell --> wire
  egress --> wire
  fleet --> wire
  fleet --> bucket
  fleet --> ltx
  cell --> delta
  cell --> storage
  storage --> ltx
  cell --> crypto
  cell --> intl
```

| Path | |
|---|---|
| `pkg/blade` | The binary: its command line, which process it is, and in `bundle.blood` the call to esbuild |
| `pkg/config` | Reads and checks `wrangler.json` |
| `pkg/wire` | Frames, and the names of objects in them. No capabilities |
| `pkg/keeper` | `keeper.blood` starting, replacing and ending processes, `spawn.blood` and `seccomp.blood` jails, `data.blood` the data directory |
| `pkg/handover` | Open descriptors for other processes. A few lines of C, the only ones, for what Blood's library lacks |
| `pkg/front` | `front.blood` main loop, `client.blood` HTTP and WebSocket connections, `switch.blood` routing, `process.blood` the other processes; for several nodes `routes.blood` where objects are, `nodes.blood` and `fleet.blood` the links to other nodes |
| `pkg/cell` | `cell.blood` main loop and turns, `vm.blood` a VM's limits and host functions, `app.blood` loading an app, `modules.blood` its files and the `node:` modules it imports, `replicate.blood` waiting for the bucket |
| `pkg/fleet` | `fleet.blood` the link and the threads, `apps.blood` deployments, `bundle.blood` their format, `objects.blood` one job after another per object, `replica.blood` taking over, committing and merging, `lease.blood`, `wake.blood` alarms, `sweep.blood` deleting, `records.blood` what the bucket holds |
| `pkg/bucket` | An S3 client, on connections that it keeps |
| `pkg/delta` | Bytes as their differences from others |
| `pkg/ltx` | Reading and writing LTX files. No capabilities |
| `pkg/storage` | An object's SQLite file, with its alarm and snapshot. `capture.blood` takes changes out of SQLite's log |
| `pkg/egress` | `egress.blood` the link and the threads, `fetch.blood` one request, `tcp.blood` the sockets, `hosts.blood` which hosts and addresses are allowed |
| `js/` | What BLADE adds to Bless's runtime: requests, sockets, storage and bindings, and in `js/system/` the built-in objects. `scripts/js.sh` puts both together and embeds them in `pkg/cell` |
| `vendor/` | [Bless](https://github.com/ryuzcorp/bless), the JavaScript engine with the web's interfaces, `Intl` and the `node:` modules, and `bsqlite`. Not in the repository: `scripts/deps.sh` fetches the pinned sources and applies `patches/`, where each patch says why it is needed |
| `tests/` | `e2e.sh` runs everything: `apps/` are programs that check themselves, `fleet.py` runs several nodes on `fleet/s3.py`, an S3 server in memory, `escape.py` tries to leave the jails, `npm/` uses packages from npm, `workerd/` runs the same programs on workerd and compares the answers, `node/` does so for the `node:` modules, on Node too, `intl/` asks workerd and BLADE random questions about `Intl`, and `sql/` compares random queries with SQLite |
