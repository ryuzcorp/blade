import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

class Session extends RpcTarget {
  #n = 0;
  own = "private";
  constructor(close) { super(); this.close = close; }
  add(n) { return this.#n += n; }
  get count() { return this.#n; }
  advance(n) { this.add(n); return this; }
  data() { return { rows: [{ value: this.#n }] }; }
  nested() { return { next: () => this.add(1), other: new Session() }; }
  echo(x) { return x; }
  [Symbol.dispose]() { this.close?.(); }
}

export class Receiver extends DurableObject {
  released = 0;
  open() { return new Session(() => this.released++); }
  format(value) { return "answer=" + value; }
  pair(a, b) { return [a, b]; }
  step() { return this.steps = (this.steps ?? 0) + 1; }
  fork(n) { return { rows: [{ value: n }], next: () => n + 1 }; }
  local(session) { return session instanceof Session; }
  releases() { return this.released; }
  echo(x) { return x; }
  async progress(onProgress) {
    return [await onProgress(1), await onProgress(2), await onProgress(3)];
  }
  async notify(subscriber, method = "ready") {
    return await subscriber[method]();
  }
  async store() {
    try { await this.ctx.storage.put("bad", { body: new ReadableStream() }); }
    catch (e) { return e.name; }
  }
  async mergeStreams(a, b, text) {
    return [text.length, await new Response(b).text(), await new Response(a).text(), "r".repeat(text.length)];
  }
  transform(stream) {
    return stream.pipeThrough(new TransformStream({
      transform(bytes, out) { out.enqueue(bytes.fill(bytes[0] + 1)); },
    }));
  }
  cancel(stream) { return stream.cancel({ why: "enough" }); }
  fail() { return new ReadableStream({ type: "bytes", pull(c) { c.error(new Error("broken stream")); } }); }
  crash() { this.ctx.abort("reset"); }
}

export class Named extends WorkerEntrypoint {
  open() { return new Session(); }
  format(value) { return "answer=" + value; }
  who() { return this.ctx.props.name; }
  async through(stub, target, fn) { return [stub.name, await stub.echo("ok"), await target.add(3), await fn(5)]; }
}

const equal = (got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(JSON.stringify(got) + " != " + JSON.stringify(want));
};
const rejected = async (fn, name, part = "") => {
  try { await fn(); } catch (e) { if (e.name === name && e.message.includes(part)) return; throw e; }
  throw new Error("expected " + name);
};
const bytes = (text) => new Response(text).body;

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/up") return new Response("up");
    const stub = env.OBJECT.getByName("one");
    // Each of these requests gets a budget of one subrequest in services.sh. A
    // separate get, callback or argument round-trip would exceed that budget.
    if (path === "/object-chain") return Response.json(await stub.open().advance(10).advance(5).count);
    if (path === "/service-chain") return Response.json(await ctx.exports.Named.open().advance(3).data().rows[0].value);
    if (path === "/local-target") return Response.json(await stub.local(stub.open()));
    if (path === "/local-property") return Response.json(await stub.format(stub.fork(7).rows[0].value));
    if (path === "/local-call") {
      const named = ctx.exports.Named;
      return Response.json(await named.format(named.open().add(4)));
    }
    if (path === "/two-calls") {
      await stub.echo("one");
      return Response.json(await stub.echo("two").catch((error) => error.message));
    }
    if (path === "/cap-chain") {
      using session = await stub.open();
      return Response.json(await session.advance(3).advance(4).data().rows[0].value);
    }
    if (path === "/hold") {
      using session = await stub.open().advance(5);
      const duplicate = session.dup();
      await duplicate.add(3);
      duplicate[Symbol.dispose]();
      await scheduler.wait(11500);
      return new Response(String(await session.count));
    }
    const checks = {};
    const test = async (name, fn) => {
      try { await fn(); checks[name] = "ok"; } catch (e) { checks[name] = String(e); }
    };
    await test("byte streams pass several grants of credit both ways", async () => {
      let i = 0;
      const stream = new ReadableStream({
        type: "bytes",
        pull(c) { if (i === 40) c.close(); else c.enqueue(new Uint8Array(65536).fill(i++)); },
      });
      const back = await stub.transform(stream);
      equal(stream.locked, true);
      let count = 0;
      for await (const part of back) {
        equal([part.length, part[0], part[65535]], [65536, count + 1, count + 1]);
        count++;
      }
      equal(count, 40);
    });
    await test("BYOB and a repeated reference", async () => {
      const body = bytes("abcdef");
      const pair = await stub.echo([body, body]);
      equal(pair[0] === pair[1], true);
      const reader = pair[0].getReader({ mode: "byob" });
      equal([...((await reader.read(new Uint8Array(3))).value)], [97, 98, 99]);
      equal([...((await reader.read(new Uint8Array(5))).value)], [100, 101, 102]);
      equal((await reader.read(new Uint8Array(1))).done, true);
    });
    await test("two attachments beside a streamed argument list", async () => {
      const n = 1048591;
      const [size, b, a, reply] = await stub.mergeStreams(bytes("a"), bytes("b"), "x".repeat(n));
      equal([size, b, a, reply.length], [n, "b", "a", n]);
    });
    await test("a value longer than the credit, then objects, strings and numbers", async () => {
      const back = await stub.echo(ReadableStream.from(["o".repeat(300000), { x: 7 }, "z", 8, new Uint8Array(0)]));
      const out = [];
      for await (const part of back) out.push(typeof part === "string" ? part.length : part);
      equal(out, [300000, { x: 7 }, 1, 8, {}]);
    });
    await test("request, response and null body", async () => {
      const req = new Request("https://example.org/a", { method: "POST", redirect: "manual", headers: { a: "b" }, body: "sent" });
      const res = new Response("answer", { status: 201, statusText: "Created", headers: { x: "y" } });
      const [a, b, empty] = await stub.echo([req, res, new Response(null, { status: 204 })]);
      equal([a.url, a.method, a.redirect, a.headers.get("a"), await a.text(), b.status, b.statusText, b.headers.get("x"), await b.text(), empty.body],
        [req.url, "POST", "manual", "b", "sent", 201, "Created", "y", "answer", null]);
      equal([req.bodyUsed, res.bodyUsed], [true, true]);
    });
    await test("cancel reason goes back and errors go forward", async () => {
      const { promise, resolve } = Promise.withResolvers();
      await stub.cancel(new ReadableStream({ type: "bytes", cancel: resolve }));
      equal(await promise, { why: "enough" });
      await rejected(async () => (await stub.fail()).getReader().read(), "TypeError", "broken stream");
    });
    await test("failed transfers release their locks and storage still clones", async () => {
      const first = bytes("ok"), locked = bytes("bad");
      const reader = locked.getReader();
      await rejected(() => stub.echo([first, locked]), "TypeError", "locked");
      equal(first.locked, false);
      await reader.read();
      reader.releaseLock();
      await rejected(() => stub.echo(locked), "TypeError", "disturbed");
      await rejected(() => stub.echo(Array.from({ length: 33 }, () => bytes("x"))), "RangeError");
      await rejected(() => structuredClone(() => {}), "DataCloneError");
      equal(await stub.store(), "DataCloneError");
    });
    await test("sessions, duplicate handles and disposal", async () => {
      const n = await stub.releases();
      let saved;
      {
        using session = await stub.open();
        saved = session;
        equal(await session.add(4), 4);
        equal(await session.count, 4);
        await rejected(() => session.own, "TypeError");
        await rejected(() => session.constructor(), "TypeError");
        const other = session.dup();
        other[Symbol.dispose]();
        equal(await new Response(await session.echo(bytes("yes"))).text(), "yes");
        const nested = await session.nested();
        equal([await nested.next(), await nested.other.add(9)], [5, 9]);
        nested[Symbol.dispose]();
        await rejected(() => nested.next(), "Error", "disposed");
      }
      await rejected(() => saved.add(1), "Error", "disposed");
      equal(await stub.releases(), n + 1);
    });
    await test("pipeline branches and late awaits share the call", async () => {
      const first = stub.step(), second = stub.step();
      const [a, b] = await stub.pair(first, second);
      equal(b, a + 1);
      using pending = stub.open();
      const plus = pending.add(3);
      const next = pending.add(4);
      equal(await Promise.all([plus, next, pending.count]), [3, 7, 7]);
      equal(await pending.count, 7);
      using session = await pending;
      equal(await session.count, 7);
      using data = stub.fork(2);
      equal(await data.next(), 3);
      using result = await data;
      equal(result.rows[0].value, 2);
    });
    await test("duplicating a pending call keeps an independent share", async () => {
      const session = stub.open();
      using copy = session.dup();
      session[Symbol.dispose]();
      equal(await copy.add(2), 2);
      let chain = copy;
      for (let i = 0; i < 36; i++) chain = chain.advance(1);
      equal(await chain.count, 38);
    });
    await test("cross-target arguments resolve before transfer", async () => {
      const named = ctx.exports.Named;
      equal(await named.format(stub.fork(3).rows[0].value), "answer=3");
      equal(await stub.format(named.open().add(5)), "answer=5");
      equal(await stub.format(env.OBJECT.getByName("other").fork(8).next()), "answer=9");
    });
    await test("properties cannot reach private state or prototypes", async () => {
      await rejected(() => stub.open().own, "TypeError", '"own"');
      await rejected(() => stub.fork(1).rows.map(() => 0), "TypeError", '"map"');
      await rejected(() => stub.open().constructor(), "TypeError", '"constructor"');
      await rejected(() => stub.open()._private(), "TypeError", '"_private"');
      await rejected(() => stub.open().valueOf(), "TypeError", '"valueOf"');
    });
    await test("callbacks return to the same worker", async () => {
      let sum = 0;
      equal(await stub.progress((step) => sum += step), [1, 3, 6]);
      equal(sum, 6);
      using echoed = await stub.echo((n) => n * 2);
      equal(await echoed(6), 12);
    });
    await test("RpcStub and dynamic proxy stubs (capnweb interop) forward methods", async () => {
      // 1. Plain object wrapped in cloudflare:workers RpcStub
      let called = 0;
      const plain = new RpcStub({ ready() { called++; return "plain-ok"; } });
      equal(await stub.notify(plain), "plain-ok");
      equal(called, 1);
      // 2. Callable Proxy mimicking capnweb's RpcStub (no own descriptor for "ready")
      const capProxy = new Proxy(() => {}, {
        get(_, prop) { if (prop === "ready") return () => "cap-ok"; },
        has(_, prop) { return prop === "ready"; },
        getOwnPropertyDescriptor() { return undefined; },
      });
      equal(await stub.notify(capProxy), "cap-ok");
      // 3. RpcTarget-prototype Proxy wrapped in RpcStub (cloudflare-os P7e pattern)
      const protoProxy = new Proxy(capProxy, {
        get(t, prop) { return Reflect.get(t, prop); },
        has(t, prop) { return prop in t; },
        getPrototypeOf() { return RpcTarget.prototype; },
      });
      equal(await stub.notify(new RpcStub(protoProxy)), "cap-ok");
      // Security: prototype/reserved/private members remain blocked on proxy stubs
      await rejected(() => stub.notify(new RpcStub({ _secret() { return 1; } }), "_secret"), "TypeError");
      await rejected(() => stub.notify(capProxy, "constructor"), "TypeError");
      await rejected(() => stub.notify(capProxy, "valueOf"), "TypeError");
      await rejected(() => stub.notify(capProxy, "missing"), "TypeError");
    });
    await test("named entrypoint, DO stub, callback and forwarded session", async () => {
      const named = ctx.exports.Named({ props: { name: "guest" } });
      using session = await named.open();
      equal(await named.through(stub, session, (x) => x + 1), ["one", "ok", 3, 6]);
      equal(await session.count, 3);
      equal(await (await stub.echo(named)).who(), "guest");
      const copy = await stub.echo(stub);
      equal([copy.id.equals(stub.id), copy.name, await copy.echo(2)], [true, "one", 2]);
    });
    await test("a dead VM never hands its callbacks to the next VM", async () => {
      const doomed = env.OBJECT.getByName("doomed");
      using old = await doomed.open();
      await rejected(() => doomed.crash(), "Error");
      using fresh = await doomed.open();
      await rejected(() => old.add(99), "TypeError");
      equal(await fresh.count, 0);
    });
    return Response.json(checks);
  },
};
