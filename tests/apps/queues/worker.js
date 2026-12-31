// The consumer notes every message under its tag, then does what its `order` says.
import { DurableObject } from "cloudflare:workers";

export class Seen extends DurableObject {
  add(value) { const all = this.all(); all.push(value); this.ctx.storage.kv.put("all", all); return all.length; }
  all() { return this.ctx.storage.kv.get("all") ?? []; }
}

const until = async (env, tag, n, limit = 300) => {
  for (let i = 0; i < limit; i++) {
    const seen = await env.SEEN.getByName(tag).all();
    if (seen.length >= n) return seen;
    await scheduler.wait(50);
  }
  return await env.SEEN.getByName(tag).all();
};
// The dead-letter consumer can run before the source queue has removed the message.
const waitForEmpty = async (queue, interval = 25) => {
  let count;
  for (let i = 0; i < 100; i++) {
    count = (await queue.metrics()).backlogCount;
    if (count === 0) break;
    await scheduler.wait(interval);
  }
  return count;
};
const equal = (got, want) => JSON.stringify(got) === JSON.stringify(want) ? "ok" : "got " + JSON.stringify(got);
const refused = async (run, type) => { try { await run(); } catch (e) { return e instanceof type; } return false; };

const checks = {
  async "json, text, bytes and v8"(env, tag) {
    await env.JOBS.send({ tag, value: [1, null, "x"] });
    await env.JOBS.send(tag + " text", { contentType: "text" });
    await env.JOBS.send(new TextEncoder().encode(tag), { contentType: "bytes" });
    await env.JOBS.send(new Map([["tag", tag]]), { contentType: "v8" });
    const seen = await until(env, tag, 4);
    return equal(seen.map((m) => m.kind).sort(), ["ArrayBuffer", "Map", "Object", "String"]);
  },
  async "a dead letter keeps its content type and body"(env, tag) {
    await env.FORWARD.sendBatch([
      { body: { tag, value: 42 }, contentType: "json" },
      { body: tag + " text", contentType: "text" },
      { body: new TextEncoder().encode(tag), contentType: "bytes" },
      { body: new Map([["tag", tag], ["date", new Date(7)]]), contentType: "v8" },
    ]);
    const seen = await until(env, tag, 4);
    const types = equal(seen.map(m => [m.queue, m.kind, m.attempts]), [
      ["dead", "Object", 1], ["dead", "String", 1], ["dead", "ArrayBuffer", 1], ["dead", "Map", 1],
    ]);
    if (types !== "ok") return types;
    return equal([seen[0].body.value, seen[1].body, seen[3].body.get("date").getTime()], [42, tag + " text", 7]);
  },
  async "messages carry an id, a time and their attempt"(env, tag) {
    const before = Date.now();
    await env.JOBS.send({ tag });
    const [m] = await until(env, tag, 1);
    return equal([m.queue, /^[0-9a-f]{32}$/.test(m.id), m.sent >= before && m.sent <= Date.now(), m.attempts], ["jobs", true, true, 1]);
  },
  async "a full batch goes at once, the rest after the timeout"(env, tag) {
    await env.JOBS.sendBatch(Array.from({ length: 12 }, (_, i) => ({ body: { tag, i } })));
    const seen = await until(env, tag, 12);
    return equal([seen.length, new Set(seen.map((m) => m.body.i)).size, Math.max(...seen.map((m) => m.batch))], [12, 12, 5]);
  },
  async "retry() and its delay"(env, tag) {
    const start = Date.now();
    await env.JOBS.send({ tag, order: "retry once" });
    const seen = await until(env, tag, 2);
    return equal([seen.map((m) => m.attempts), Date.now() - start >= 1000, seen[0].id === seen[1].id], [[1, 2], true, true]);
  },
  async "a handler that throws retries, then the message goes to the dead letter queue"(env, tag) {
    await env.JOBS.send({ tag, order: "throw" });
    const seen = await until(env, tag, 4);
    return equal(seen.map((m) => [m.queue, m.attempts]), [["jobs", 1], ["jobs", 2], ["jobs", 3], ["dead", 1]]);
  },
  async "ack() stands even if the handler throws"(env, tag) {
    await env.JOBS.send({ tag, order: "ack and throw" });
    await until(env, tag, 1);
    await scheduler.wait(1500);
    return equal((await until(env, tag, 1)).length, 1);
  },
  async "waitUntil() that rejects retries"(env, tag) {
    await env.JOBS.send({ tag, order: "reject later" });
    return equal((await until(env, tag, 2)).map((m) => m.attempts), [1, 2]);
  },
  async "delaySeconds"(env, tag) {
    const start = Date.now();
    await env.JOBS.send({ tag }, { delaySeconds: 1 });
    await until(env, tag, 1);
    return equal(Date.now() - start >= 1000, true);
  },
  async "a queue nobody reads takes messages"(env) { await env.UNREAD.send("kept"); return "ok"; },
  async "what a queue refuses"(env) {
    const { JOBS } = env;
    return equal(await Promise.all([
      refused(() => JOBS.send("x".repeat(131072)), RangeError),
      refused(() => JOBS.sendBatch(Array(101).fill({ body: 1 })), RangeError),
      refused(() => JOBS.sendBatch(Array(3).fill({ body: "x".repeat(100000) })), RangeError),
      refused(() => JOBS.send("x", { contentType: "yaml" }), TypeError),
      refused(() => JOBS.sendBatch([{ body: "x", contentType: null }]), TypeError),
      refused(() => JOBS.sendBatch([{ body: {}, contentType: "bytes" }]), TypeError),
      refused(() => JOBS.send("é".repeat(65537), { contentType: "text" }), RangeError),
      refused(() => JOBS.send(new Uint8Array(131073), { contentType: "bytes" }), RangeError),
      refused(() => JOBS.send(5, { contentType: "text" }), TypeError),
      refused(() => JOBS.send(undefined), TypeError),
      refused(() => JOBS.send("x", { delaySeconds: -1 }), RangeError),
    ]), Array(11).fill(true));
  },
};

const tagOf = (body) => {
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (body instanceof Map) return body.get("tag");
  return typeof body === "string" ? body.split(" ")[0] : body.tag;
};

// Each of the four handlers must see the others before it can return.
let cell;
async function parallel(batch, env) {
  const [a, b] = batch.messages;
  const { tag, i } = a.body;
  const seen = env.SEEN.getByName(tag);
  cell ??= crypto.randomUUID();
  if (a.attempts > 1) {
    for (const m of batch.messages) {
      await seen.add({ i: m.body.i, attempt: m.attempts, at: Date.now() });
      if (m.body.i === 5) m.retry();
    }
    return;
  }
  await seen.add({ i, cell, ids: batch.messages.map(m => m.id), attempt: a.attempts, at: Date.now() });
  for (let n = 0; n < 100; n++) {
    if ((await seen.all()).length >= 4) break;
    await scheduler.wait(25);
    if (n === 99) await seen.add({ timeout: true });
  }
  if (i === 0) { a.ack(); batch.retryAll({ delaySeconds: 1 }); b.ack(); }
  if (i === 2) { b.retry({ delaySeconds: 1 }); batch.ackAll(); }
  if (i === 4) { a.ack(); throw new Error("only the unacknowledged message retries"); }
  if (i === 6) { batch.ackAll(); batch.retryAll(); }
}

async function concurrent(env) {
  const tag = crypto.randomUUID();
  const result = await env.PARALLEL.sendBatch(Array.from({ length: 8 }, (_, i) => ({ body: { tag, i } })));
  const seen = await until(env, tag, 8);
  const first = seen.filter(m => m.attempt === 1);
  const retries = seen.filter(m => m.attempt === 2);
  const ids = first.flatMap(m => m.ids);
  const metrics = result.metadata.metrics;
  return Response.json({
    "four batches overlap on four cells": equal([first.length, new Set(first.map(m => m.cell)).size, seen.some(m => m.timeout)], [4, 4, false]),
    "each id belongs to just one batch": equal([ids.length, new Set(ids).size], [8, 8]),
    "explicit decisions survive a throw and batch decisions": equal(retries.map(m => m.i).sort(), [1, 3, 5]),
    "both retry delays apply": equal(retries.filter(m => m.i !== 5).every(m => m.at - first.find(f => f.i === m.i - 1).at >= 1000), true),
    "only the exhausted message reaches the dead letter queue": equal(seen.filter(m => m.queue === "dead").map(m => m.body.i), [5]),
    "send metadata and live metrics": equal([metrics.backlogCount, metrics.backlogBytes > 0, metrics.oldestMessageTimestamp instanceof Date,
      await waitForEmpty(env.PARALLEL)], [8, true, true, 0]),
  });
}

export default {
  async queue(batch, env, ctx) {
    if (batch.queue === "forward") return batch.retryAll();
    if (batch.queue === "parallel") return parallel(batch, env);
    for (const m of batch.messages) {
      const kind = Object.prototype.toString.call(m.body).slice(8, -1);
      await env.SEEN.getByName(tagOf(m.body)).add({
        queue: batch.queue, batch: batch.messages.length, id: m.id, sent: m.timestamp.getTime(), attempts: m.attempts, kind, body: m.body,
      });
    }
    // Only the message with an order fails, whatever else is in its batch.
    const ordered = batch.queue === "dead" ? [] : batch.messages.filter((m) => m.body.order);
    if (ordered.length === 0) return;
    for (const m of batch.messages) if (!ordered.includes(m)) m.ack();
    for (const m of ordered) {
      if (m.attempts > 1 && m.body.order !== "throw") m.ack();
      else if (m.body.order === "wait") await scheduler.wait(31000);
      else if (m.body.order === "retry once") m.retry({ delaySeconds: 1 });
      else if (m.body.order === "ack and throw") m.ack();
      else if (m.body.order === "reject later") ctx.waitUntil(Promise.reject(new Error("later")));
    }
    if (ordered.some((m) => m.body.order.includes("throw"))) throw new Error("as ordered");
  },

  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/up") return new Response("up");
    if (path === "/slow") {
      const tag = crypto.randomUUID();
      const start = Date.now();
      await env.JOBS.send({ tag, order: "wait" });
      const backlog = await waitForEmpty(env.JOBS, 400);
      const seen = await env.SEEN.getByName(tag).all();
      return Response.json([Date.now() - start > 30000, seen.map(m => m.attempts), backlog]);
    }
    if (path === "/interrupt") {
      await env.JOBS.send({ tag: "interrupted", order: "wait" });
      return Response.json((await until(env, "interrupted", 1)).map(m => m.attempts));
    }
    if (path === "/redelivered") {
      const [first, next] = await until(env, "interrupted", 2);
      return Response.json([first.id === next.id, next.attempts]);
    }
    if (path === "/concurrent") return concurrent(env);
    if (path === "/seed") {
      const result = await env.PULL.sendBatch([
        { body: { job: 1 }, contentType: "json" },
        { body: "two", contentType: "text" },
        { body: Uint8Array.of(42, 0, 255, 7).subarray(1, 3), contentType: "bytes" },
        { body: new Map([["job", 4]]), contentType: "v8" },
      ]);
      return Response.json(result.metadata.metrics);
    }
    if (path === "/limits") {
      const body = "é".repeat(65536);
      const result = await env.UNREAD.sendBatch(new Set([{ body, contentType: "text" }, { body: new Uint8Array(131072), contentType: "bytes" }]));
      return Response.json(result.metadata.metrics);
    }
    if (path === "/secret") return new Response(String(env.BLADE_QUEUE_TOKEN));
    if (path === "/after-restart") {
      return Response.json({ "a message outlives a crash": equal((await until(env, "restart", 1, 600)).length > 0, true) });
    }
    const run = crypto.randomUUID();
    const results = await Promise.all(Object.entries(checks).map(async ([name, check], i) => {
      try { return [name, await check(env, run + i)]; } catch (e) { return [name, String(e.stack)]; }
    }));
    await env.JOBS.send({ tag: "restart" }, { delaySeconds: 2 });
    return Response.json(Object.fromEntries(results));
  },
};
