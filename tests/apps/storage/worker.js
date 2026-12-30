// KV, R2 and D1.
const equal = (got, want) => JSON.stringify(got) === JSON.stringify(want) ? "ok" : "got " + JSON.stringify(got);
const failure = async (run) => { try { await run(); } catch (e) { return e.name + ": " + e.message; } return "no error"; };

// A stream of `size` bytes whose every thousandth says where it is.
const mark = (at) => (at / 1000) & 255;
const firstMark = (at) => (1000 - at % 1000) % 1000;
const pattern = (size) => {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at === size) return controller.close();
      const bytes = new Uint8Array(Math.min(50001, size - at));
      for (let i = firstMark(at); i < bytes.length; i += 1000) bytes[i] = mark(at + i);
      at += bytes.length;
      controller.enqueue(bytes);
    },
  });
};
// Its length, and how many of those are wrong, when it starts `at` bytes in.
const measure = async (stream, at = 0) => {
  const start = at;
  let wrong = 0;
  for await (const bytes of stream) {
    for (let i = firstMark(at); i < bytes.length; i += 1000) if (bytes[i] !== mark(at + i)) wrong++;
    at += bytes.length;
  }
  return [at - start, wrong];
};

const kv = {
  async "values come back as each type"({ KV }) {
    await KV.put("a", JSON.stringify({ x: "\u00e9" }));
    return equal([await KV.get("a"), await KV.get("a", "json"), (await KV.get("a", { type: "arrayBuffer" })).byteLength, await new Response(await KV.get("a", "stream")).json()],
      ["{\"x\":\"\u00e9\"}", { x: "\u00e9" }, 10, { x: "\u00e9" }]);
  },
  async "what is not there is null"({ KV }) {
    return equal([await KV.get("nothing"), await KV.getWithMetadata("nothing")], [null, { value: null, metadata: null, cacheStatus: null }]);
  },
  async "empty and binary values"({ KV }) {
    await KV.put("empty", "");
    await KV.put("binary", new Uint8Array([0, 255, 10]));
    return equal([await KV.get("empty"), [...new Uint8Array(await KV.get("binary", "arrayBuffer"))]], ["", [0, 255, 10]]);
  },
  async "metadata and expiration"({ KV }) {
    const at = Math.floor(Date.now() / 1000) + 100;
    await KV.put("dated/1", "v", { metadata: { n: 1 }, expiration: at });
    const { value, metadata } = await KV.getWithMetadata("dated/1");
    return equal([value, metadata, (await KV.list({ prefix: "dated/" })).keys], ["v", { n: 1 }, [{ name: "dated/1", expiration: at, metadata: { n: 1 } }]]);
  },
  async "many keys at once"({ KV }) {
    await KV.put("m1", "1");
    await KV.put("m2", "x".repeat(2000000));
    const found = await KV.get(["m1", "m2", "m3"]);
    return equal([found.get("m1"), found.get("m2").length, found.get("m3")], ["1", 2000000, null]);
  },
  async "delete"({ KV }) {
    await KV.put("gone", "1");
    await KV.delete("gone");
    await KV.delete("gone");
    return equal(await KV.get("gone"), null);
  },
  async "list in pages, in the order of the bytes"({ KV }) {
    const names = ["l/\u{1f600}", "l/a", "l/\uffee", "l/b", "l/"];
    await Promise.all(names.map((name) => KV.put(name, "1")));
    await KV.put("m", "outside");
    const seen = [];
    let page = { cursor: undefined };
    do {
      page = await KV.list({ prefix: "l/", limit: 2, cursor: page.cursor });
      seen.push(...page.keys.map((key) => key.name));
    } while (!page.list_complete);
    return equal(seen, ["l/", "l/a", "l/b", "l/\uffee", "l/\u{1f600}"]);
  },
  async "20 MB as a stream"({ KV }) {
    await KV.put("big", pattern(20000000));
    return equal(await measure(await KV.get("big", "stream")), [20000000, 0]);
  },
  async "a value that is replaced can be read to its end"({ KV }) {
    await KV.put("replaced", pattern(3000000));
    const old = await KV.get("replaced", "stream");
    await KV.put("replaced", "new");
    return equal([await measure(old), await KV.get("replaced")], [[3000000, 0], "new"]);
  },
  async "an upload that breaks off changes nothing"({ KV }) {
    await KV.put("kept", "before");
    let pieces = 0;
    const broken = new ReadableStream({ pull(c) { if (++pieces > 30) throw new Error("broken"); c.enqueue(new Uint8Array(60000)); } });
    return equal([(await failure(() => KV.put("kept", broken))) !== "no error", await KV.get("kept")], [true, "before"]);
  },
  async "what KV refuses"({ KV }) {
    const calls = [
      () => KV.put("", "v"), () => KV.put("k".repeat(513), "v"), () => KV.put("k", 5), () => KV.put("k", "v", { expirationTtl: 10 }),
      () => KV.put("k", "v", { metadata: "m".repeat(1100) }), () => KV.put("k", pattern(27000000)), () => KV.get("a", "yaml"),
    ];
    const failed = [];
    for (const call of calls) failed.push((await failure(call)).split(":")[0]);
    return equal([failed, await KV.get("k")], [["TypeError", "Error", "TypeError", "Error", "Error", "Error", "TypeError"], null]);
  },
};

const r2 = {
  async "an object and what is known about it"({ R2 }) {
    const put = await R2.put("a", "h\u00e9llo", { httpMetadata: { contentType: "text/plain", cacheExpiry: new Date(86400000) }, customMetadata: { by: "me" } });
    const got = await R2.get("a");
    const headers = new Headers();
    got.writeHttpMetadata(headers);
    return equal([await got.text(), got.size, got.etag === put.etag, got.httpEtag, got.customMetadata, [...headers], (await R2.head("a")).version === put.version, got.uploaded instanceof Date],
      ["h\u00e9llo", 6, true, "\"" + put.etag + "\"", { by: "me" }, [["content-type", "text/plain"], ["expires", "Fri, 02 Jan 1970 00:00:00 GMT"]], true, true]);
  },
  async "nothing there"({ R2 }) { return equal([await R2.get("nothing"), await R2.head("nothing"), await R2.delete("nothing") ?? null], [null, null, null]); },
  async "ranges"({ R2 }) {
    await R2.put("range", "0123456789");
    const read = async (range) => { const o = await R2.get("range", { range }); return [await o.text(), o.range.offset, o.range.length]; };
    return equal([await read({ offset: 2, length: 3 }), await read({ offset: 7 }), await read({ suffix: 2 }), await read({ offset: 8, length: 100 }), await read(new Headers({ range: "bytes=1-2" }))],
      [["234", 2, 3], ["789", 7, 3], ["89", 8, 2], ["89", 8, 2], ["12", 1, 2]]);
  },
  async "a range past the end"({ R2 }) { return equal((await failure(() => R2.get("range", { range: { offset: 10 } }))).startsWith("Error: get: The requested range is not satisfiable"), true); },
  async "conditions"({ R2 }) {
    const { etag } = await R2.put("cond", "1");
    const same = await R2.get("cond", { onlyIf: { etagDoesNotMatch: etag } });
    const header = await R2.get("cond", { onlyIf: new Headers({ "if-none-match": "\"x\", \"" + etag + "\"" }) });
    const taken = await R2.put("cond", "2", { onlyIf: { etagMatches: "other" } });
    const create = await R2.put("cond", "2", { onlyIf: { etagDoesNotMatch: "*" } });
    const swap = await R2.put("cond", "3", { onlyIf: { etagMatches: etag } });
    return equal([same.body, header.body, taken, create, swap !== null, await (await R2.get("cond", { onlyIf: { uploadedBefore: new Date(Date.now() + 10000) } })).text()], [undefined, undefined, null, null, true, "3"].map((v) => v ?? null));
  },
  async "list with a delimiter, in pages"({ R2 }) {
    for (const key of ["d/1", "d/2", "d/x/1", "d/x/2", "d/y/1", "d/z", "e"]) await R2.put(key, key);
    const seen = [];
    let page = {};
    do {
      page = await R2.list({ prefix: "d/", delimiter: "/", limit: 2, cursor: page.cursor });
      seen.push([page.objects.map((o) => o.key), page.delimitedPrefixes]);
    } while (page.truncated);
    return equal(seen, [[["d/1", "d/2"], []], [[], ["d/x/", "d/y/"]], [["d/z"], []]]);
  },
  async "delete several"({ R2 }) {
    await R2.delete(["d/1", "d/2", "never"]);
    return equal((await R2.list({ prefix: "d/" })).objects.map((o) => o.key), ["d/x/1", "d/x/2", "d/y/1", "d/z"]);
  },
  async "30 MB as a stream, and a range of it"({ R2 }) {
    await R2.put("big", pattern(30000000));
    const part = await R2.get("big", { range: { offset: 12345678, length: 5000000 } });
    return equal([await measure((await R2.get("big")).body), await measure(part.body, 12345678)], [[30000000, 0], [5000000, 0]]);
  },
  async "a multipart upload, resumed and out of order"({ R2 }) {
    await R2.delete("multi");
    const { uploadId } = await R2.createMultipartUpload("multi", { customMetadata: { m: "1" } });
    const upload = R2.resumeMultipartUpload("multi", uploadId);
    const second = await upload.uploadPart(2, "the end");
    const replaced = await upload.uploadPart(1, "short");
    const first = await upload.uploadPart(1, pattern(6000000));
    const early = await failure(() => upload.complete([replaced, second]));
    const before = await R2.head("multi");
    const object = await upload.complete([second, first]);
    const got = await R2.get("multi", { range: { offset: 5999999 } });
    return equal([early !== "no error", before, object.size, object.customMetadata, (await got.text()).slice(1), (await failure(() => upload.complete([first]))) !== "no error"], [true, null, 6000007, { m: "1" }, "the end", true]);
  },
  async "small parts and aborted uploads"({ R2 }) {
    const upload = await R2.createMultipartUpload("small");
    const parts = [await upload.uploadPart(1, "a"), await upload.uploadPart(2, "b")];
    const small = await failure(() => upload.complete(parts));
    await upload.abort();
    return equal([small, (await failure(() => upload.uploadPart(3, "c"))), await R2.head("small")],
      ["Error: Every part but the last must have at least 5 MiB", "Error: The multipart upload does not exist", null]);
  },
  async "each SHA checksum, as bytes and hex, survives a refused replacement"({ R2 }) {
    const bytes = new TextEncoder().encode("abc");
    for (const bits of [1, 256, 384, 512]) {
      const field = "sha" + bits;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-" + bits, bytes));
      for (const value of [digest, digest.buffer, digest.toHex()]) {
        const put = await R2.put(field, bytes, { [field]: value });
        if (put.checksums.toJSON()[field] !== digest.toHex()) return "bad put " + field;
      }
      const error = await failure(() => R2.put(field, "different", { [field]: digest }));
      if (!error.includes("(10037)")) return error;
      const got = await R2.get(field);
      const head = await R2.head(field);
      if (await got.text() !== "abc" || new Uint8Array(got.checksums[field]).toHex() !== digest.toHex()
          || head.checksums.toJSON()[field] !== digest.toHex()) return "bad read " + field;
    }
    return equal((await failure(() => R2.put("sum", "v", { sha256: "00" }))).startsWith("TypeError"), true);
  },
  async "SSE-C protects the object and its ranges"({ R2 }) {
    const bytes = new Uint8Array(200000).fill(97);
    const sha256 = await crypto.subtle.digest("SHA-256", bytes);
    const put = await R2.put("secret", bytes, { ssecKey: secret, sha256 });
    const got = await R2.get("secret", { ssecKey: secret.toHex(), range: { offset: 65530, length: 20 } });
    const head = await R2.head("secret", { ssecKey: secret.buffer });
    const md5 = new Uint8Array(await crypto.subtle.digest("MD5", secret)).toHex();
    for (const options of [{}, { ssecKey: new Uint8Array(32) }]) {
      for (const op of ["get", "head"]) {
        const error = await failure(() => R2[op]("secret", options));
        if (!error.includes("SSE-C")) return op + ": " + error;
      }
    }
    return equal([put.ssecKeyMd5, head.ssecKeyMd5, await got.text(), got.checksums.toJSON().sha256],
      [md5, md5, "a".repeat(20), new Uint8Array(sha256).toHex()]);
  },
  async "a resumed encrypted upload checks its parts and whole checksum"({ R2 }) {
    const bytes = new TextEncoder().encode("the encrypted multipart value");
    const sha512 = await crypto.subtle.digest("SHA-512", bytes);
    const { uploadId } = await R2.createMultipartUpload("sealed", { ssecKey: secret, sha512 });
    const upload = R2.resumeMultipartUpload("sealed", uploadId);
    const wrong = await failure(() => upload.uploadPart(1, bytes, { ssecKey: new Uint8Array(32) }));
    const first = await upload.uploadPart(1, "wrong", { ssecKey: secret });
    const mismatch = await failure(() => upload.complete([first]));
    const resumed = R2.resumeMultipartUpload("sealed", uploadId, { ssecKey: secret.toHex() });
    const put = await resumed.complete([await resumed.uploadPart(1, bytes)]);
    const got = await R2.get("sealed", { ssecKey: secret });
    return equal([wrong.includes("SSE-C"), mismatch.includes("10037"), put.checksums.toJSON(), await got.text()],
      [true, true, { sha512: new Uint8Array(sha512).toHex() }, "the encrypted multipart value"]);
  },
};

const d1 = {
  async "exec, prepare, bind and the ways to read"({ DB }) {
    const { count } = await DB.exec("DROP TABLE IF EXISTS users;\nCREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, data BLOB); -- a ; here\nCREATE INDEX by_name ON users(name);");
    const run = await DB.prepare("INSERT INTO users(name, data) VALUES (?1, ?2), (?1, NULL)").bind("Ann", new Uint8Array([1, 2])).run();
    const all = await DB.prepare("SELECT * FROM users ORDER BY id").all();
    const one = DB.prepare("SELECT id, name FROM users WHERE id = ?");
    return equal([count, run.success, run.meta.changes, run.meta.last_row_id, all.results, await one.bind(2).first(), await one.bind(1).first("name"), await one.bind(9).first(), await one.bind(1).raw({ columnNames: true })],
      [3, true, 2, 2, [{ id: 1, name: "Ann", data: [1, 2] }, { id: 2, name: "Ann", data: null }], { id: 2, name: "Ann" }, "Ann", null, [["id", "name"], [1, "Ann"]]]);
  },
  async "columns with the same name"({ DB }) { return equal(await DB.prepare("SELECT 1 AS a, 2 AS a").raw(), [[1, 2]]); },
  async "a batch is all or nothing"({ DB }) {
    await DB.exec("DROP TABLE IF EXISTS once; CREATE TABLE once(n INTEGER UNIQUE)");
    const add = DB.prepare("INSERT INTO once VALUES (?)");
    const failed = await failure(() => DB.batch([add.bind(1), add.bind(2), add.bind(1)]));
    const none = await DB.prepare("SELECT COUNT(*) AS n FROM once").first("n");
    const results = await DB.batch([add.bind(1), DB.prepare("SELECT n FROM once")]);
    return equal([failed.startsWith("Error: D1_ERROR"), none, results[0].meta.changes, results[1].results], [true, 0, 1, [{ n: 1 }]]);
  },
  async "a trigger"({ DB }) {
    await DB.exec("DROP TABLE IF EXISTS log; DROP TABLE IF EXISTS t; CREATE TABLE log(n); CREATE TABLE t(n); CREATE TRIGGER copy AFTER INSERT ON t BEGIN INSERT INTO log VALUES (CASE WHEN NEW.n THEN 'yes' END); INSERT INTO log VALUES (2); END; INSERT INTO t VALUES (1)");
    return equal(await DB.prepare("SELECT n FROM log").raw(), [["yes"], [2]]);
  },
  async "errors reach the caller"({ DB }) {
    const start = [];
    for (const [sql, ...params] of [["SELECT * FROM missing"], ["SELECT ?"], ["ATTACH 'x' AS y"], ["SELECT 1; PRAGMA journal_mode = OFF"], ["SELECT * FROM _blade_kv"]]) {
      start.push((await failure(() => DB.prepare(sql).bind(...params).all())).startsWith("Error: D1_ERROR"));
    }
    return equal([start, (await failure(async () => DB.prepare("SELECT ?").bind(undefined))).includes("D1_TYPE_ERROR")], [Array(5).fill(true), true]);
  },
  async "sessions"({ DB }) {
    const session = DB.withSession("first-primary");
    const initial = session.getBookmark();
    const read = (s) => s.prepare("SELECT count(*) AS n FROM users").first("n");
    await read(session);
    const before = session.getBookmark();
    await session.batch([DB.prepare("INSERT INTO users(name) VALUES ('extra')"), DB.prepare("DELETE FROM users WHERE name = 'extra'")]);
    const written = session.getBookmark();
    const sequence = (bookmark) => Number.parseInt(bookmark.slice(9), 16);
    const resumed = DB.withSession(before);
    await read(resumed);
    const caughtUp = resumed.getBookmark();
    const failed = await failure(() => resumed.batch([DB.prepare("DELETE FROM users"), DB.prepare("INSERT INTO missing VALUES (1)")]));
    const other = DB.withSession("first-unconstrained");
    const rows = await read(other);
    const afterRollback = other.getBookmark();
    const future = DB.withSession("00000001-ffffffffffffffff");
    const futureRows = await read(future);
    const opaque = DB.withSession("not-a-bookmark").getBookmark();
    await DB.exec("CREATE TABLE bookmark_test(n); DROP TABLE bookmark_test; SELECT 1");
    await read(other);
    const script = other.getBookmark();
    await DB.prepare("UPDATE users SET name='Ann' WHERE id=1").run();
    const final = await read(other);
    return equal([initial, /^00000001-[0-9a-f]{16}$/.test(before), sequence(written) - sequence(before), caughtUp, resumed.getBookmark(),
      failed.startsWith("Error: D1_ERROR"), rows, afterRollback, futureRows, opaque,
      sequence(script) - sequence(written), sequence(other.getBookmark()) - sequence(script), final],
      [null, true, 1, written, written, true, 2, written, 2, "not-a-bookmark", 1, 1, 2]);
  },
};

const run = async (checks, env, results, prefix) => {
  for (const [name, check] of Object.entries(checks)) {
    try { results[prefix + name] = await check(env); } catch (e) { results[prefix + name] = String(e.stack); }
  }
};

const secret = new TextEncoder().encode("customer-key-0123456789abcdefxyz");
const cacheUrl = "https://shared.test/index?q=1";
let cell;
const cacheRequest = (lang, url = cacheUrl) => new Request(url, { headers: { "x-lang": lang } });
const cacheTest = async (path, R2) => {
  const cache = caches.default;
  const named = await caches.open("custom");
  const other = await caches.open("default");
  const headers = { vary: "X-Lang", "cache-control": "max-age=120" };
  const unsupported = (field) => `Error: The '${field}' field on 'CacheQueryOptions' is not implemented.`;
  if (path === "/cache-write") {
    await cache.put(cacheRequest("en"), new Response("hello", { headers }));
    await cache.put(cacheRequest("de"), new Response("hallo", { headers }));
    await named.put(cacheUrl, new Response("named"));
    await other.put(cacheUrl, new Response("other"));
    await cache.put(cacheUrl + "0", new Response(pattern(12000000), { headers: { "cache-control": "max-age=120" } }));
    await R2.put("cross-cell", "the encrypted cross-cell value", { ssecKey: secret });
    return new Response("ok");
  }
  if (path === "/cache-read") {
    cell ??= crypto.randomUUID();
    const text = async (store, req, options) => (await store.match(req, options))?.text();
    const request = new Request(cacheUrl, { method: "HEAD" });
    const headMiss = await named.match(request);
    const head = await named.match(request, { ignoreMethod: true });
    const result = equal([
      await text(cache, cacheRequest("en")), await text(cache, cacheRequest("de")), await text(cache, cacheRequest("fr")),
      await text(cache, cacheRequest("de", cacheUrl + "2")),
      await failure(() => cache.match(cacheUrl, { ignoreSearch: true })),
      await failure(() => cache.match(cacheUrl, { ignoreVary: false })),
      await text(named, cacheUrl), await text(other, cacheUrl), headMiss, await head.text(), head.headers.get("content-length"),
      await (await R2.get("cross-cell", { ssecKey: secret })).text(),
    ], ["hallo", "hallo", "hallo", null, unsupported("ignoreSearch"), unsupported("ignoreVary"),
      "named", "other", null, "named", "5", "the encrypted cross-cell value"]);
    return Response.json({ cell, result });
  }
  if (path === "/cache-full") {
    const size = 200000;
    const urls = Array.from({ length: 12 }, (_, i) => "https://full.test/" + i);
    const failed = [];
    for (const url of urls) {
      const answer = new Response(new Uint8Array(size).fill(7), { headers: { "cache-control": "max-age=120" } });
      await cache.put(url, answer).catch((e) => failed.push(String(e)));
    }
    const sizes = [];
    for (const url of urls) sizes.push((await (await cache.match(url))?.arrayBuffer())?.byteLength ?? 0);
    const kept = sizes.filter((n) => n > 0);
    // At most one put in a full cache is lost: it makes the room for the next.
    const again = async () => {
      for (let i = 0; i < 2; i++) await cache.put("https://full.test/again", new Response(new Uint8Array(size), { headers: { "cache-control": "max-age=120" } }));
      return (await (await cache.match("https://full.test/again"))?.arrayBuffer())?.byteLength;
    };
    return Response.json({
      "no put fails": equal(failed, []),
      "some are kept, and whole": equal(kept.length > 0 && kept.length < urls.length && kept.every((n) => n === size), true),
      "the oldest made room": equal(sizes[0], 0),
      "a new one is kept again": equal(await again(), size),
    });
  }
  if (path === "/cache-restart") {
    const error = await failure(async () => (await R2.get("cross-cell", { ssecKey: secret })).text());
    return Response.json({
      "a cache hit": equal(await (await named.match(cacheUrl)).text(), "named"),
      "a modified tag fails": equal(error.includes("authentication failed"), true),
    });
  }
  const timed = cacheUrl + "3";
  await cache.put(timed, new Response("short", { headers: { "cache-control": "max-age=1" } }));
  const before = await (await cache.match(timed)).text();
  const cookie = cacheUrl + "4";
  await cache.put(cookie, new Response("public", { headers: { "cache-control": "max-age=90, private=Set-Cookie", "set-cookie": "private=1" } }));
  const withoutCookie = await cache.match(cookie);
  const piece = await cache.match(new Request(cacheUrl + "0", { headers: { range: "bytes=9000000-10000123" } }));
  const full = await measure((await cache.match(cacheUrl + "0")).body);
  await scheduler.wait(1100);
  const expired = await cache.match(timed);
  const differentSearch = await cache.delete(cacheUrl + "2");
  const ignoredSearch = await failure(() => cache.delete(cacheRequest("en", cacheUrl + "2"), { ignoreSearch: true }));
  const deleted = await cache.delete(cacheRequest("fr"));
  const missing = await cache.match(cacheRequest("en"));
  const rest = await cache.delete(cacheUrl);
  const ignoredVary = await failure(() => cache.delete(cacheUrl, { ignoreVary: false }));
  return Response.json({
    expiry: equal([before, expired], ["short", null]),
    stream: equal(full, [12000000, 0]),
    range: equal([piece.status, await measure(piece.body, 9000000)], [206, [1000124, 0]]),
    cookie: equal([await withoutCookie.text(), withoutCookie.headers.get("set-cookie")], ["public", null]),
    deletion: equal([differentSearch, deleted, missing, rest, await cache.match(cacheUrl)], [false, true, null, false, null]),
    "unsupported options": equal([ignoredSearch, ignoredVary], [unsupported("ignoreSearch"), unsupported("ignoreVary")]),
  });
};

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/up") return new Response("up");
    if (path === "/staging") {
      const bucket = env.R2;
      for (const name of ["aborted", "abandoned", "active", "completed"]) {
        const upload = await bucket.createMultipartUpload(name, {
          httpMetadata: { contentType: "text/plain", cacheExpiry: new Date(1700000000000) },
          customMetadata: { name },
        });
        await upload.uploadPart(1, "replaced");
        const part = await upload.uploadPart(1, name);
        if (name === "aborted") await upload.abort();
        if (name === "completed") {
          await upload.uploadPart(2, "not selected");
          await upload.complete([part]);
        }
      }
      return new Response("staged");
    }
    if (path === "/inspect") {
      const head = await env.R2.head("completed");
      const got = await env.R2.get("completed");
      const fields = o => [o.key, o.version, o.size, o.etag, o.httpEtag, o.uploaded.getTime(),
        o.httpMetadata.contentType, o.httpMetadata.cacheExpiry.getTime(), o.customMetadata.name, o.checksums.toJSON()];
      return Response.json({
        "same multipart metadata": equal(fields(got), fields(head)),
        "multipart shape": equal([head.size, head.httpMetadata.contentType, head.httpMetadata.cacheExpiry.getTime(),
          head.customMetadata.name, head.checksums.toJSON(), head.body === undefined, await got.text()],
          [9, "text/plain", 1700000000000, "completed", {}, true, "completed"]),
      });
    }
    if (path.startsWith("/cache-")) return cacheTest(path, env.R2);
    if (path === "/bookmark") {
      const session = env.DB.withSession();
      await session.prepare("SELECT 1").run();
      return new Response(session.getBookmark());
    }
    if (path === "/fill") {
      await env.DB.exec("CREATE TABLE large(id INTEGER PRIMARY KEY, b BLOB); INSERT INTO large(b) VALUES (zeroblob(80000)), (zeroblob(80000)), (zeroblob(80000))");
      return new Response("filled");
    }
    if (path === "/shrink") {
      const state = async () => {
        const session = env.DB.withSession();
        const count = await session.prepare("SELECT count(*) AS n FROM large").first("n");
        return [count, session.getBookmark()];
      };
      const [before, first] = await state();
      await env.DB.prepare("DELETE FROM large WHERE id=1").run();
      const [middle, second] = await state();
      await env.DB.exec("DELETE FROM large WHERE id=2");
      const [after, third] = await state();
      const refused = await failure(() => env.DB.prepare("INSERT INTO large DEFAULT VALUES").run());
      return Response.json({
        "partial deletes commit": equal([before, middle, after], [3, 2, 1]),
        "both bookmarks advance": equal(first < second && second < third, true),
        "still full": equal(refused.includes("SQLITE_FULL"), true),
      });
    }
    if (path === "/dump") {
      await env.DB.exec("CREATE VIEW names AS SELECT name FROM users; CREATE TABLE payload(b BLOB); INSERT INTO payload VALUES (zeroblob(12000))");
      const image = await env.DB.dump();
      if (!(image instanceof ArrayBuffer)) throw new Error("Expected an ArrayBuffer");
      return new Response(image);
    }
    if (request.method === "PUT") return Response.json(await env.R2.put("upload", request.body));
    if (path === "/upload") return new Response((await env.R2.get("upload"))?.body);
    if (path === "/after-restart") {
      return Response.json({
        "KV stays": equal(await measure(await env.KV.get("big", "stream")), [20000000, 0]),
        "SSE-C stays": equal(await (await env.R2.get("sealed", { ssecKey: secret })).text(), "the encrypted multipart value"),
        "R2 stays": equal(await measure((await env.R2.get("big")).body), [30000000, 0]),
        "D1 stays": equal(await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first("n"), 2),
      });
    }
    const results = {};
    await Promise.all([run(kv, env, results, "KV: "), run(r2, env, results, "R2: "), run(d1, env, results, "D1: ")]);
    return Response.json(results);
  },
};
