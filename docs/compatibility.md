---
title: Compatibility
description: What of the Workers platform works, and what does not.
group: Start
order: 2
---

- **Inbound TLS 1.3** with HTTP/2 multiplexing and HTTP/1.1 over ALPN. WebSockets use HTTP/1.1 Upgrade over
  `wss://`. The Worker sees an `https://` request URL for both protocols.
- **Packages from npm**, with esbuild. TypeScript without it too.
- **[Workers in Blood](blood.md)** instead of JavaScript, with bindings and Durable Objects.
- **WebAssembly:** `.wasm` files that the app or a package imports, also as `x.wasm?module`; all of WebAssembly 2.0,
  and relaxed SIMD; memory, tables and globals survive hibernation. `@resvg/resvg-wasm`, `yoga-wasm-web`, `sql.js` and
  `@silvia-odwyer/photon` run as they are. It is interpreted: loops that only compute take
  5 to 13 times as long as in workerd.
- **`Intl`**, with the languages, currencies, units and time zones that workerd has. The data is read out of workerd, and
  both are asked the same random questions: rare combinations of options differ.
- **`node:` modules**, with `nodejs_compat` or a compatibility date from 2026-08-04 on: `assert`, `buffer`, `crypto`
  (hashes, HMAC, PBKDF2, HKDF, random, secret keys, asymmetric keys, signatures and key agreement), `diagnostics_channel`, `events`,
  `net` and `tls` (clients), `os`, `path`, `process`, `querystring`, `stream`, `string_decoder`, `timers`, `url`, `util`,
  `zlib` (gzip, deflate, Brotli and Zstandard) and a few smaller ones,
  with workerd's answers. `AsyncLocalStorage` with `nodejs_als` too. `pg`, `postgres`, `mysql2`, `ioredis` and `redis`
  reach their servers.
- **Hyperdrive** exposes `connectionString`, `host`, `ip`, `port`, `user`, `password`, `database` and `connect()`.
  For `postgres://` and `postgresql://` it supports cleartext password, MD5 and SCRAM-SHA-256 authentication.
  The origin connection is plain by default or with `sslmode=disable`. With `require`, `verify-ca` or `verify-full`
  blade requires TLS and verifies both certificate and name. These are the only URL options.
  `mysql://` provides a TCP tunnel without pooling or password substitution. The server must accept the
  synthetic login or the client must supply its own credentials.
- **Keys and signatures:** `node:crypto` generates RSA, RSA-PSS, EC (P-256, P-384 and P-521), Ed25519 and X25519
  key pairs. It reads and writes PEM, DER and JWK, signs and verifies messages in one call or with `createSign`
  and `createVerify`, and computes shared secrets with `diffieHellman`. The same curves work in `crypto.subtle`.
- **Compression:** `node:zlib` streams Zstandard with an 8 MiB decoding window limit and writes checksummed 32 KiB
  blocks. `level` sets the search effort for gzip and deflate (0 stores the bytes). Brotli uses `BROTLI_PARAM_QUALITY`.
- **`node:fs` and `node:fs/promises`** with the same Node compatibility setting. Read the linked JavaScript under
  `/bundle`, or write temporary files under `/tmp`. Each invocation gets its own directory. All temporary files in one
  VM share 16 MiB and 4,096 entries. There are also `/dev/null`, `/dev/zero`, `/dev/full` and `/dev/random`.
- **`node:http` and `node:https`** clients use `fetch` and its `--allow-fetch` list. To serve requests, import
  `httpServerHandler` from `cloudflare:node` and `export default httpServerHandler(http.createServer(listener))`.
  Request and response bodies stream in both directions.
- **Static assets:** `GET` and `HEAD`, also with a range or `If-None-Match`. All four ways of `html_handling`. For a path
  that has no file, `not_found_handling` can give it the nearest `404.html` or, for a single page app, `index.html`.
  `run_worker_first` for all requests or by path, with `*` and exceptions that begin with `!`.
  In the assets directory, `_redirects` can redirect or rewrite a path with status `200`, and `_headers` can set,
  append or remove headers. Both take `*` and `:name` captures. `.assetsignore` keeps matching files out of both
  static responses and the deployed assets. Restart or deploy again to pick up changes to the rules.
- **`HTMLRewriter`** transforms UTF-8 response bodies as they arrive. Element, text, comment, doctype, end-tag and
  document-end handlers can be async. Select by tag, id, class, attribute, child or descendant, with `:not()`,
  `:first-child`, `:first-of-type`, `:nth-child()`, `:nth-of-type()` and selector lists. A transform preserves the
  content type and drops the old content length. [Parser limits](architecture.md#htmlrewriter) bound unfinished markup.
- **HTTP** supports streamed uploads to the network, services and Durable Objects. A buffer, a
  `FixedLengthStream` or a stream with `expectedLength` supplies the length. Other streams use chunked
  encoding on HTTP/1.1 even if the caller sets `Content-Length`. HTTPS negotiates HTTP/2 and multiplexes
  requests per host, port and client certificate. HTTP header strings use UTF-8. Malformed incoming
  bytes become U+FFFD. BLADE rejects line breaks and NUL in field values.
- **Client certificates** support HTTPS `fetch`, including WebSocket upgrades, with TLS 1.3, the host
  allowlist and same-origin redirects. `env.CERT.connect(address, { secureTransport: "on" })`
  authenticates TCP sockets under `--allow-connect`. Use `"starttls"` to authenticate when `socket.startTls()` upgrades the connection.
- **Email Workers** support `cloudflare:email`, raw `EmailMessage` sends, local or service events,
  rejection, forwarding, replies and an optional outbound webhook. Messages are limited to 8 MiB
  with a header section within 64 KiB. SMTP and structured message builders are unavailable.
- **Rate limits** share one in-memory sliding window per `namespace_id`, including legacy
  `unsafe.bindings` entries. Each key counts the current and previous 10- or 60-second buckets,
  weighted by overlap: approximate under memory pressure, the way Cloudflare's is. At most 65,536
  keys are tracked; the expired ones go first, then the least recently used. A full map evicts,
  never refuses for want of room, and a key under its limit is always admitted. Counts reset when
  blade restarts. **Version metadata** uses the local build and config file. **Analytics Engine**
  writes each point as one JSON row to local SQLite and retains the latest 10,000. The hosted
  Analytics SQL API is unavailable.
- **Workers:** `fetch`, `email`, `queue`, `scheduled` and `tail` handlers, as an object or a `WorkerEntrypoint`; service bindings, with
  `fetch` and RPC, to itself and to other Workers, also with `Symbol.dispose`. Service fetches follow up to 20 redirects,
  with `manual` to return the redirect or `error` to throw (requires `fetch_redirect_error`). `ctx.props` from the binding or from
  `ctx.exports.Name({ props })`; `waitUntil`, also after the answer;
  streamed bodies both ways, also into buffers of your own (`mode: "byob"`); `CompressionStream` and `DecompressionStream` (`gzip`, `deflate`, `deflate-raw`, `brotli`); WebSockets,
  incoming, in pairs, and outgoing with `new WebSocket(url, protocols?)` under the same allowlist as `fetch`; timers; `fetch` and `cloudflare:sockets`, each
  with an allowlist, gzip, deflate, Brotli and Zstandard in the answers to `fetch`, and `data:` URLs;
  `crypto.subtle` with `DigestStream`; `URL` and `URLPattern`;
  `TextDecoder` for UTF-8, UTF-16 and the encodings of one byte per character; `FormData` and `Blob`; `structuredClone`;
  `MessageChannel`, `MessageEvent`, `ErrorEvent` and `reportError`, and the whole `console`.
  `reportError(value)` dispatches a synchronous, cancelable error on the global scope. Calling
  `preventDefault()` suppresses the console message. The pinned workerd dispatches a noncancelable event.
- **Server-sent events.** `new EventSource(url)` uses `fetch`, including its allowlist and subrequest limit on
  every reconnect. The client handles custom events, multiline data, `retry` and `Last-Event-ID`. Credentials
  must be omitted or false. `EventSource.from(stream)` reads an existing stream without reconnecting.
  Call `close()` to stop early. An open source closes when the response stream and `waitUntil` work finish.
  One event buffers at most 16 MiB; a longer line or event closes the source with an error.
- **User Timing.** With Node compatibility from 2026-03-17 or `enable_global_performance_classes`, use
  `performance.mark()`, `measure()`, the entry queries and the clear methods. The last 1,024 entries are
  retained per VM. Automatic timestamps use the same turn clock as `Date.now()`. Performance observers
  accept registrations but do not deliver records. `PerformanceObserver.supportedEntryTypes` returns a
  fresh list through a getter. Workerd exposes it as a read-only data property.
- **Timers.** Node timer handles are enabled with Node compatibility
  from 2026-02-10, or explicitly with `enable_nodejs_global_timers`.
- A script with no default export can use `addEventListener("fetch", handler)`. Call
  `event.respondWith(responseOrPromise)` during dispatch. The event also supports `waitUntil()` and
  `passThroughOnException()`. Outbound requests still require `--allow-fetch`.
- Import `env` and `withEnv` from `cloudflare:workers`. `withEnv(bindings, fn)` replaces the bindings visible
  through the imported `env` inside `fn` and its async continuations. Concurrent calls have separate scopes.
- `new crypto.DigestStream(algorithm)` accepts SHA-1, SHA-256, SHA-384, SHA-512 and MD5. Close the writable
  stream before awaiting its `digest` promise for the result as an `ArrayBuffer`.
- **Caches:** `caches.default` and `caches.open(name)`, shared by the cells and Workers of the app. Streamed bodies,
  expiry, ranges and conditional requests. Matching is by URL only and the newest write wins: `Vary: *` throws,
  other `Vary` values are accepted but not matched, `HEAD` misses, and `ignoreSearch` and `ignoreVary`
  throw, exactly like workerd. Each cache keeps up to
  1 GiB in 50,000 responses. After that, or when its storage is full, the oldest make room.
- **RPC** to objects and Workers, with everything a structured clone can carry, and also `ReadableStream`, `Request`,
  `Response`, stubs of objects and services, functions and instances of `RpcTarget`. Arguments and answers alike.
  `using session = await stub.open()` gives a handle back when it goes out of scope. Use `dup()` for an
  independent share. Calls and property reads can be chained before awaiting, for example
  `await stub.open().profile.email()`. A chain built before the send takes one subrequest.
  On classes, RPC exposes prototype methods and getters. On plain objects and arrays it reads own keys.
  Names starting with `_` and members of `Object.prototype` are unavailable over RPC.
  BLADE also supports indexed array paths and passing pending RPC calls or properties as arguments.
  A same-target argument is evaluated on the receiver. Other destinations receive its resolved value.
  The pinned workerd rejects pending arguments with `DataCloneError` and does not resolve array indices.
  BLADE also lets you dispose of a pending property read and duplicate a promise before awaiting it.
- **Binding sockets** connect a Worker to a Durable Object or service. `stub.connect("echo:1234")` returns a
  `Socket` and calls the bound object's or Worker's `connect(socket)` handler. The address identifies the
  connection to the handler. No external TCP connection is made. Binding sockets do not support TLS.
- **Durable Objects:** also those of another Worker (`script_name`).
  `sql.exec`, `kv` and async storage, `transaction` and `transactionSync`; alarms; hibernating WebSockets with tags,
  attachments and automatic answers. SQL cursors support early `close()` and `using`.
  A failed `blockConcurrencyWhile` breaks pending calls and rolls back open transactions. Get a fresh
  stub to reach the next instance.
  `getCurrentBookmark()` and `getBookmarkForTime(number | Date)` give points in the root object's
  history. Bookmarks sort in commit order within one object. `onNextSessionRestoreBookmark(point)`
  returns the current bookmark for undo. The last choice takes effect on abort, hibernation or restart.
  Choose the current point to cancel. A restore includes SQL, KV, alarms and all facets. Facets cannot
  choose a point of their own. A bookmark cannot split an open transaction.
  History is bounded by space and commits, with no guaranteed number of days. A time in the future
  or before the retained history, and a foreign, damaged or expired bookmark, throw.
  The pinned local workerd numbers bookmark requests and refuses time lookup and restore.
  `ctx.facets.get(name, () => ({ class: ctx.exports.Child }))` opens a child with its own SQL and KV storage.
  `abort(name, error)` resets it and keeps its data. `delete(name)` removes its data and descendants.
  `clone(source, target)` copies a subtree. Exported facet classes can set independent storage alarms.
  `env.NS.jurisdiction("eu")` scopes object ids. BLADE preserves the jurisdiction on the id and does
  not enforce geographic placement or compliance requirements. The class namespace of an id cannot
  be told from the id alone.
- **KV:** metadata, expiry, listing by prefix. **R2:** ranges, conditions, multipart uploads, MD5,
  SHA-1, SHA-256, SHA-384, SHA-512 and `ssecKey` (AES-256-GCM). **D1:** `batch`, `exec`, causal sessions with commit
  bookmarks, and `dump()` for databases up to 8 MiB including internal storage. A dump contains the user database
  without BLADE's bookkeeping tables.
- **SQL** supports `RIGHT`, `FULL` and `NATURAL JOIN`, and priority traversal with `ORDER BY` in a recursive CTE.
- **Workflows:** durable steps, retries with constant, linear or exponential backoff, timeouts, sleep and event waits.
  Steps can register rollback handlers. Instances support partial restarts and status subscriptions.
- **Worker Loaders:** each child has its own CPU and subrequest ceilings. A parent can delegate tail consumers
  and use `getDurableObjectClass` to start a class as a facet in the child's VM.
- **Queues:** at least once, with concurrent [Worker batches](configuration.md#queues) or [HTTP pull](cli.md#pulling-messages).
  `send` and `sendBatch` take `json` (default), `text`, `bytes` or `v8` as `contentType`. BLADE uses its own
  structured clone for `v8`. A message holds up to 128 KiB, a send batch up to 100 messages and 256 KiB.
  Both return `metadata.metrics`. The binding also has `metrics()`. The first `ack` or `retry` stands,
  including one from `ackAll` or `retryAll`. A failed handler retries the undecided messages.
- **Cron triggers:** on the app and its services. A run that was due while BLADE was down happens once, at the next start.

## Compatibility dates

Supported flags and their date defaults share one table. An explicit flag overrides the date;
setting both the enable and disable flags refuses the config, whatever their order.

`global_navigator` enables `Navigator` and `navigator` from 2022-03-21. The user agent is
`Cloudflare-Workers`. `enable_navigator_language` adds `language` and `languages` from 2025-05-19.
Use `no_global_navigator` or `disable_navigator_language` to opt out.

`nodejs_compat_populate_process_env` adds text bindings to `process.env` from 2025-04-01
when Node compatibility is enabled. `nodejs_compat_do_not_populate_process_env` opts out.
`disallow_importable_env` makes `env` imported from `cloudflare:workers` unavailable.
`nodejs_process_version_24` selects the Node 24 version strings from 2026-11-24;
`no_nodejs_process_version_24` keeps the older strings.

From 2026-12-01, `wasm_source_url_support` gives imported WebAssembly modules percent-encoded
`file:///bundle/` source names in stack traces under the new module registry. Without the flag
the names stay as they were: the legacy registry uses the module path, the new one an unencoded
`file:///bundle/` URL.

## What does not work

- Host files, persistent files in `/tmp`, filesystem watchers and OS listening sockets. HTTP servers receive Worker
  requests only. `net.createServer` and `tls.createServer` throw. A package may import other unsupported `node:` modules
  and gets an error when it uses one. `node:zlib` rejects `dictionary` options. Zstandard uses fixed settings.
  As in workerd, the web's `CompressionStream` and `DecompressionStream` reject `"zstd"`.
- TLS older than 1.3 for sockets.
- Classes that extend `Function`. A `FinalizationRegistry` never calls back. `eval` and
  `new Function` throw, as they do on Cloudflare, so template engines that make code from text need their precompiled form.
- In regular expressions, properties of strings (`\p{RGI_Emoji}`). `\p{…}` knows Unicode 16.
- In `Intl`: Persian, calendars other than the Gregorian and the Buddhist, and `v8BreakIterator`. `Segmenter` finds no
  words in Thai, Chinese and Japanese, only characters.
- WebAssembly: threads and exceptions. Compiling from
  bytes throws, as on Cloudflare.
- Of Workers AI: search, WebSockets and batch jobs. Of Worker Loaders: streaming tails and per-entrypoint limits.
- RSA key generation outside 2048 through 4096 bits in steps of 128, or with another exponent than 65537.
  `node:crypto` supports AES-CBC encrypted PKCS#8 private keys and legacy RSA PEM, but not DES-EDE3-CBC,
  JWK export for RSA-PSS keys or a separate digest for MGF1.
- Modern WebCrypto algorithms and `KeyObject.from`. Ed25519 uses the native verifier; no flag enables legacy verification.
- A `fetch` redirect cannot repeat a body after more than 8 MiB have gone out.
- Config for anything else, and most compatibility flags.
- `TextDecoder` for Chinese, Japanese and Korean encodings other than Unicode.
