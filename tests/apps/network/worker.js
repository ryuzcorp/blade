import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { connect } from "cloudflare:sockets";

const bytes = (s) => new TextEncoder().encode(s);
const equal = (got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(JSON.stringify({ got, want }));
};
const refused = async (fn) => {
  try { await fn(); } catch (e) { return e.message; }
  throw new Error("unexpected success");
};

export class Echo extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(() => scheduler.wait(10));
  }
  async connect(socket) {
    const { localAddress } = await socket.opened;
    const writer = socket.writable.getWriter();
    if (localAddress === "fail.test:1") throw new Error("echo failed");
    if (localAddress === "idle.test:1") return socket.closed;
    if (localAddress === "cancel.test:1") {
      this.cancelClosed = socket.closed.then(() => true);
      await socket.readable.cancel();
      return socket.closed;
    }
    for await (const chunk of socket.readable) await writer.write(chunk);
    await writer.write(bytes(this.ctx.id.name + "/" + localAddress));
    await writer.close();
  }
  waitForCancel() { return this.cancelClosed; }
}
export class NoHandler extends DurableObject {}

export class Local extends WorkerEntrypoint {
  async connect(socket) {
    const { localAddress } = await socket.opened;
    await socket.writable.getWriter().write(bytes(this.ctx.props.label + "/" + localAddress));
  }
}

async function bindingTests(env, test) {
  const stub = env.ECHO.getByName("echo");
  await test("stub.connect streams through several credit windows and a half-close", async () => {
    const socket = stub.connect("echo.test:321", { allowHalfOpen: true });
    const read = new Response(socket.readable).text();
    const writer = socket.writable.getWriter();
    const text = "0123456789".repeat(90000);
    // The first piece may arrive before the handler's input gate opens.
    await writer.write(bytes(text));
    await writer.close();
    equal(await socket.opened, { remoteAddress: "echo.test:321" });
    equal(await read === text + "echo/echo.test:321", true);
    await socket.closed;
    await socket.close();
  });
  await test("close releases a writer waiting for credit", async () => {
    const socket = stub.connect("idle.test:1");
    await socket.opened;
    const write = socket.writable.getWriter().write(new Uint8Array(512 * 1024));
    const error = refused(() => write);
    await scheduler.wait(10);
    await socket.close();
    equal(await error, "The socket is closed");
    await socket.closed;
  });
  await test("both binding sockets close when the handler cancels reading first", async () => {
    const socket = stub.connect("cancel.test:1", { allowHalfOpen: true });
    await socket.opened;
    // A write larger than the credit window can only fail once the peer cancels.
    const writer = socket.writable.getWriter();
    equal(await refused(() => writer.write(new Uint8Array(512 * 1024))), "The socket is closed");
    await socket.readable.cancel();
    await socket.closed;
    equal(await stub.waitForCancel(), true);
  });
  await test("service.connect has its props and address", async () => {
    const socket = env.LOCAL.connect({ hostname: "service.test", port: 4321 });
    equal(await new Response(socket.readable).text(), "local/service.test:4321");
    await socket.closed;
  });
  await test("a missing handler rejects both promises", async () => {
    const socket = env.NONE.getByName("missing").connect("a:1");
    const error = "proxy request failed, cannot connect to the specified address";
    equal(await refused(() => socket.opened), error);
    equal(await refused(() => socket.closed), error);
  });
  await test("handler failures end the response stream", async () => {
    const socket = stub.connect("fail.test:1");
    await socket.opened;
    equal(await refused(() => socket.closed), "echo failed");
    equal(await refused(() => socket.readable.getReader().read()), "echo failed");
  });
  await test("immediate TLS and STARTTLS are refused", async () => {
    equal(await refused(() => stub.connect("a:1", { secureTransport: "on" })), "Incoming CONNECT with TLS not supported");
    const socket = stub.connect("a:1", { secureTransport: "starttls" });
    await socket.opened;
    equal(await refused(() => socket.startTls().opened), "startTls() is not supported on this connection.");
    await socket.closed;
  });
}

async function poolTests(env, test, base) {
  const read = async (path, init) => (await fetch(base + path, init)).text();
  await test("one connection for sized, chunked and empty replies", async () => {
    equal(await read("/id"), "1");
    equal(await read("/chunk"), "1");
    equal(await read("/empty"), "");
    equal(await read("/id"), "1");
  });
  await test("the operator endpoint has its own connection", async () => {
    equal((await env.AI.run("test", {})).id, "2");
    equal(await read("/id"), "1");
    equal((await env.AI.run("test", {})).id, "2");
  });
  for (const path of ["close", "old", "extra", "stale"]) {
    await test("new connection after " + path, async () => {
      const id = await read("/id");
      equal(await read("/" + path), id);
      equal(await read("/id") !== id, true);
    });
  }
  await test("the request can close its connection", async () => {
    const id = await read("/id", { headers: { Connection: "close" } });
    equal(await read("/id") !== id, true);
  });
  await test("a buffered POST gets one fresh try before the first byte", async () => {
    const id = await read("/id");
    const [next, count, body] = (await read("/retry", { method: "POST", body: "payload" })).split("/");
    equal([next !== id, count, body], [true, "2", "payload"]);
  });
  await test("no retry after a partial or interim head", async () => {
    for (const path of ["partial", "interim"]) {
      await read("/id");
      await refused(() => read("/" + path));
    }
    equal(await read("/counts"), "1/1");
  });
  await test("a failed decoder retires the connection", async () => {
    const id = await read("/id");
    await refused(() => read("/malformed"));
    equal(await read("/id") !== id, true);
  });
  await test("a live upload is sent once", async () => {
    const body = new ReadableStream({ start(c) { c.enqueue(bytes("upload")); c.close(); } });
    await refused(() => read("/upload", { method: "POST", body }));
    equal(await read("/uploads"), "1");
  });
  await test("cancelling mid-body closes the socket", async () => {
    const response = await fetch(base + "/cancel");
    const id = response.headers.get("x-connection");
    const reader = response.body.getReader();
    await reader.read();
    await reader.cancel();
    equal(await read("/id") !== id, true);
    for (let i = 0; i < 50; i++) {
      if (await read("/closed/" + id) === "true") return;
      await scheduler.wait(10);
    }
    throw new Error("cancelled socket still open");
  });
}

const exchange = (url) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url, ["chat", "blade"]);
  equal(ws.readyState, WebSocket.CONNECTING);
  equal(ws.url, url.replace(/^http/, "ws"));
  let accepted = false;
  try { ws.accept(); accepted = true; } catch (e) { equal(e.name, "TypeError"); }
  equal(accepted, false);
  const seen = [];
  ws.onopen = () => {
    seen.push(ws.readyState, ws.protocol);
    ws.binaryType = "blob";
    ws.send(new Uint8Array([5]));
  };
  ws.onmessage = ({ data }) => {
    if (data instanceof Blob) {
      seen.push(data.size);
      ws.binaryType = "arraybuffer";
      ws.send(new Uint8Array([7, 9]));
    } else {
      seen.push(data instanceof ArrayBuffer, ...new Uint8Array(data));
      ws.close(1000, "done");
    }
  };
  ws.onerror = (event) => reject(new Error(event.message));
  ws.onclose = (event) => resolve([...seen, ws.readyState, event.code, event.reason, event.wasClean]);
});

async function sourceTests(origin, denied, test) {
  const receive = async (path, listen) => {
    const source = new EventSource(origin + path, { withCredentials: false });
    const { promise, resolve, reject } = Promise.withResolvers();
    const timeout = setTimeout(() => reject(new Error("EventSource timed out")), 3000);
    try {
      equal([source.url, source.withCredentials, source.readyState], [origin + path, false, EventSource.CONNECTING]);
      listen(source, resolve, reject);
      return await promise;
    } finally { clearTimeout(timeout); }
  };
  if (denied) {
    await test("disabled fetch never opens a stream", async () => {
      const error = await receive("/stream", (source, resolve, reject) => {
        source.onopen = () => reject(new Error("unexpected connection"));
        source.onerror = event => resolve([source.readyState, event.message.includes("--allow-fetch")]);
      });
      equal(error, [EventSource.CLOSED, true]);
    });
    return;
  }
  await test("events, last id on reconnect and close during dispatch", async () => {
    const events = await receive("/stream", (source, resolve, reject) => {
      const seen = [];
      source.onopen = () => seen.push(["open", source.readyState]);
      source.onerror = event => {
        if (source.readyState === EventSource.CLOSED) return reject(new Error(event.message));
        seen.push(["retry", source.readyState]);
      };
      source.onmessage = event => {
        seen.push([event.data, event.origin, event.lastEventId, event instanceof MessageEvent]);
        if (event.data === "7") {
          source.close();
          source.close();
          seen.push(["closed", source.readyState]);
          resolve(seen);
        }
      };
      source.addEventListener("update", event => seen.push([event.type, event.data, event.lastEventId]));
    });
    equal(events, [
      ["open", 1], ["café\nline two", origin, "42-☃", true], ["update", "2", "42-☃"],
      ["go", origin, "7", true],
      ["retry", 0], ["open", 1], ["7", origin, "7", true], ["closed", 2],
    ]);
  });
  await test("leave an active source for invocation cleanup", async () => {
    await receive("/leave-open", (source, resolve, reject) => {
      source.onmessage = resolve;
      source.onerror = reject;
    });
  });
  await test("an overlong line closes the source instead of growing", async () => {
    // Streamed in small pieces, so only the parser ever holds the whole line.
    const text = new TextEncoder();
    let sent = 0;
    const big = new ReadableStream({
      start(controller) { controller.enqueue(text.encode("data: ")); },
      pull(controller) {
        if (sent++ < 17 * 1024) controller.enqueue(new Uint8Array(1024).fill(120));
        else {
          controller.enqueue(text.encode("\n\n"));
          controller.close();
        }
      },
    });
    const source = EventSource.from(big);
    const outcome = await new Promise(resolve => {
      const timeout = setTimeout(() => resolve(["timeout", source.readyState]), 15000);
      source.onmessage = () => { clearTimeout(timeout); resolve(["message", source.readyState]); };
      source.onerror = event => { clearTimeout(timeout); resolve(["error", source.readyState, event instanceof ErrorEvent]); };
    });
    source.close();
    equal(outcome, ["error", EventSource.CLOSED, true]);
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/up") return new Response("ok");
    const checks = {};
    const test = async (label, run) => {
      try { await run(); checks[label] = "ok"; } catch (e) { checks[label] = String(e); }
    };
    if (url.pathname === "/pool") {
      await poolTests(env, test, "http://127.0.0.1:" + url.searchParams.get("port"));
      return Response.json(checks);
    }
    if (url.pathname === "/") {
      await bindingTests(env, test);
      await test("User Timing shares the turn clock and bounds the timeline", () => {
        performance.clearMarks();
        performance.clearMeasures();
        const now = Date.now();
        const mark = performance.mark("a");
        const detail = { n: 1 };
        const measure = performance.measure("work", { start: "a", detail });
        detail.n++;
        equal([mark.startTime, performance.now(), measure.duration, measure.detail.n], [now, now, 0, 1]);
        for (let i = 0; i < 1024; i++) performance.mark(String(i));
        equal([performance.getEntries().length, performance.getEntriesByName("a").length], [1024, 0]);
        performance.clearMarks();
        equal(performance.getEntries(), []);
      });
      await test("reportError delivers a cancelable error synchronously", () => {
        const value = new TypeError("caught");
        let captured;
        addEventListener("error", function (event) {
          event.preventDefault();
          captured = [event instanceof ErrorEvent, event.error === value, event.target === globalThis,
            this === globalThis, event.currentTarget === globalThis, event.message, event.cancelable, event.defaultPrevented];
        }, { once: true });
        reportError(value);
        equal(captured, [true, true, true, true, true, "Uncaught TypeError: caught", true, true]);
      });
      return Response.json(checks);
    }
    if (url.pathname.startsWith("/sse")) {
      const origin = "http://127.0.0.1:" + url.searchParams.get("port");
      if (url.pathname === "/sse-forward") {
        const source = new EventSource(origin + "/forward");
        return new Response(new ReadableStream({
          start(controller) {
            source.addEventListener("message", event => {
              controller.enqueue(new TextEncoder().encode(event.data));
              controller.close();
            }, { once: true });
            source.onerror = () => controller.error(new Error("stream closed before first event"));
          },
        }));
      }
      if (url.pathname === "/sse-background") {
        const source = new EventSource(origin + "/background");
        ctx.waitUntil(new Promise(resolve => { source.onmessage = source.onerror = resolve; }));
        return new Response("waiting");
      }
      await sourceTests(origin, url.pathname === "/sse-denied", test);
      return Response.json(checks);
    }
    const { http, https, tcp, http4, tcp4 } = JSON.parse(url.searchParams.get("ports"));
    if (url.pathname === "/restricted") {
      const base = `http://[::1]:${http}`;
      await test("an explicit port permits the first hop only", async () => {
        equal(await (await fetch(base + "/")).text(), `[::1]:${http}`);
        await refused(() => fetch(base + "/cross-port"));
      });
      await test("WebSockets use the same port rules", async () => {
        equal(await exchange(base + "/echo"), [1, "blade", 1, true, 7, 9, 3, 1000, "done", true]);
        await refused(() => exchange(`wss://[::1]:${https}/echo`));
      });
      return Response.json(checks);
    }
    if (url.pathname === "/denied") {
      // Both families have live listeners. A connection refusal cannot hide a missed check.
      for (const [host, webPort, tcpPort] of [["[::1]", http, tcp], ["[::ffff:127.0.0.1]", http4, tcp4]]) {
        await test("fetch refuses " + host, () => refused(() => fetch(`http://${host}:${webPort}/`)));
        await test("TCP refuses " + host, () => refused(() => connect(`${host}:${tcpPort}`).opened));
        await test("WebSocket refuses " + host, async () => {
          const events = await new Promise((resolve) => {
            const ws = new WebSocket(`ws://${host}:${webPort}/echo`);
            const got = [];
            ws.onopen = () => resolve("opened");
            ws.onerror = () => got.push("error");
            ws.onclose = (e) => resolve([...got, e.code, e.wasClean]);
          });
          equal(events, ["error", 1006, false]);
        });
      }
      return Response.json(checks);
    }
    await test("bufferedAmount counts sends until the turn ends", async () => {
      const ws = new WebSocket(`ws://[::1]:${http}/echo`);
      const seen = [];
      await new Promise((resolve, reject) => {
        ws.onerror = reject;
        ws.onopen = async () => {
          ws.send("x");
          await Promise.resolve();
          seen.push(ws.bufferedAmount);
        };
        ws.onmessage = async ({ data }) => {
          seen.push(ws.bufferedAmount);
          if (data === "x") {
            ws.send("yz");
            await Promise.resolve();
            seen.push(ws.bufferedAmount);
          } else {
            ws.close();
            resolve();
          }
        };
      });
      equal(seen, [1, 0, 2, 0]);
    });
    for (const [scheme, port] of [["http", http], ["https", https]]) {
      const base = `${scheme}://[::1]:${port}`;
      await test(scheme + " literal and Host header", async () => {
        equal(await (await fetch(base + "/redirect")).text(), `[::1]:${port}`);
      });
      for (const prefix of [base, base.replace(/^http/, "ws")]) {
        await test(prefix, async () => equal(await exchange(prefix + "/echo"), [1, "blade", 1, true, 7, 9, 3, 1000, "done", true]));
      }
    }
    await test("fetch falls back to IPv6", async () => {
      equal(await (await fetch(`http://localhost:${http}/`)).text(), "localhost:" + http);
    });
    for (const host of ["[::1]", "localhost"]) {
      await test("TCP " + host, async () => {
        const socket = connect(`${host}:${tcp}`);
        await socket.opened;
        await socket.writable.getWriter().write(bytes("hello"));
        equal(await new Response(socket.readable).text(), "hello");
        await socket.closed;
      });
    }
    return Response.json(checks);
  },
};
