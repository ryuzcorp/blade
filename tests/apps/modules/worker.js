import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import text from "./query.sql";
import bytes from "./data.bin";
import lib from "./lib.common";
import { moduleName } from "./sub.mjs";

const check = (v) => v ? "ok" : "failed";
const child = `
import { connect } from "cloudflare:sockets";
import { env as globals } from "cloudflare:workers";
export default {
  async fetch(request, env) {
    const reject = async (fn) => { try { await fn(); return false; } catch { return true; } };
    return Response.json({
      keys: Object.keys(globals).sort(),
      msg: env.MSG,
      parent: globalThis.parentMarker ?? null,
      blocked: await reject(() => fetch("https://example.invalid/")),
      socket: await reject(() => connect("example.invalid:80")),
      service: await (await env.API.fetch("https://self.test/bound")).text(),
    });
  },
};`;

const dynamic = (source, options) => ({
  compatibilityDate: "2026-12-14", mainModule: "worker.js", modules: { "worker.js": source }, ...options,
});

export class Parent extends DurableObject {
  record(item) { this.ctx.storage.kv.put("trace", item); }
  trace() { return this.ctx.storage.kv.get("trace"); }
  async facet() {
    this.ctx.storage.kv.put("n", 42);
    this.ctx.facets.delete("loaded");
    const worker = this.env.LOADER.get("class", () => dynamic(`
      import { DurableObject } from "cloudflare:workers";
      export class Plugin extends DurableObject {
        bump() {
          const { kv, sql } = this.ctx.storage;
          sql.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY)");
          sql.exec("INSERT INTO items DEFAULT VALUES");
          kv.put("n", (kv.get("n") ?? 0) + 1);
          return [kv.get("n"), sql.exec("SELECT count(*) AS n FROM items").one().n, this.env.SECRET ?? null, this.ctx.props.tag];
        }
        fetch() { return new Response(String(this.ctx.storage.kv.get("n"))); }
      }
    `));
    const get = () => this.ctx.facets.get("loaded", () => ({ class: worker.getDurableObjectClass("Plugin", { props: { tag: "ok" } }) }));
    const first = await get().bump();
    this.ctx.facets.abort("loaded", new Error("reset"));
    const second = await get().bump();
    return [first, second, await (await get().fetch("https://plugin.test")).text(), this.ctx.storage.kv.get("n")];
  }
}

export class Observe extends WorkerEntrypoint {
  async tail([item]) {
    const id = new URL(item.event.request.url).pathname.slice(1);
    await this.env.PARENT.getByName(id).record([item.outcome, item.logs[0]?.message[0], item.event.response.status]);
  }
}

let creations = 0;
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/up") return new Response("up");
    if (path === "/bound") return new Response(env.SECRET);
    globalThis.parentMarker = true;
    const entry = env.LOADER.get("cached", async () => {
      creations++;
      return {
        compatibilityDate: "2026-12-14", mainModule: "child.js", modules: { "child.js": child },
        env: { MSG: "hello", API: env.SELF }, globalOutbound: null,
      };
    }).getEntrypoint();
    const get = () => entry.fetch("https://child.test/");
    const a = await (await get()).json();
    const before = creations;
    const b = await (await get()).json();
    const cached = creations === before && b.msg === a.msg;
    // Keep an entrypoint across enough loads to evict the original child.
    for (let i = 0; i < 33; i++) {
      const stub = env.LOADER.get("other-" + i, () => ({
        compatibilityDate: "2025-01-01",
        mainModule: "other.js",
        modules: { "other.js": "export default { fetch() { return new Response('ok'); } }" },
      })).getEntrypoint();
      if (await (await stub.fetch("https://child.test/")).text() !== "ok") throw new Error("load failed");
    }
    const reloaded = await (await get()).json();
    const evicted = creations === before + 1 && reloaded.msg === a.msg;
    const id = crypto.randomUUID();
    const parent = env.PARENT.getByName(id);
    const limited = env.LOADER.load(dynamic(`
      export default { async fetch(req, env) {
        console.log("child log");
        await env.API.fetch("https://self.test/bound");
        try { await env.API.fetch("https://self.test/bound"); }
        catch (e) { return new Response(e.message); }
        return new Response("unbounded");
      } };
    `, { limits: { cpuMs: 100, subrequests: 1 }, env: { API: env.SELF }, tails: [env.OBSERVER] }));
    const limit = await (await limited.getEntrypoint().fetch("https://limited.test/" + id)).text();
    let trace;
    for (let i = 0; i < 80 && !trace; i++) {
      trace = await parent.trace();
      if (!trace) await scheduler.wait(20);
    }
    const facet = await parent.facet();
    let exceeded = false;
    try {
      await env.LOADER.load(dynamic("export default { fetch() { for (;;) {} } }", { limits: { cpuMs: 20 } }))
        .getEntrypoint().fetch("https://busy.test/");
    } catch (e) { exceeded = e.message.includes("limit"); }
    return Response.json({
      text: check(text === "SELECT 'café';\n"),
      data: check(bytes instanceof ArrayBuffer && String(new Uint8Array(bytes)) === "0,255,42,128"),
      cjs: check(lib.peer === 3 && lib.text === text && lib.filename === "/bundle/lib.common" && lib.dirname === "/bundle"),
      esm: check(moduleName === "/bundle/sub.mjs"),
      bindings: check(a.msg === "hello" && String(a.keys) === "API,MSG" && a.service === env.SECRET),
      isolation: check(a.parent === null && a.blocked && a.socket),
      cached: check(cached),
      eviction: check(evicted),
      "loaded Worker charged across awaits": check(limit === "Too many subrequests."),
      "loaded Worker CPU ceiling": check(exceeded),
      "delegated tail with logs": check(JSON.stringify(trace) === JSON.stringify(["ok", "child log", 200])),
      "loaded facet storage, props and isolation": check(JSON.stringify(facet) === JSON.stringify([[1, 1, null, "ok"], [2, 2, null, "ok"], "2", 42])),
    });
  },
};
