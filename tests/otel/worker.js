import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { channel } from "node:diagnostics_channel";

export class Counter extends DurableObject {
  async ping() { console.log("object log"); return "object"; }
}
export class Service extends WorkerEntrypoint {
  async ping() { console.log("service log"); return "service"; }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/up") return new Response("up");
    console.log("otel console", url.pathname);
    channel("otel-test").publish({ message: "diagnostic" });
    if (url.pathname === "/error") throw new Error("otel exception");
    if (url.pathname === "/run") {
      const object = await env.OBJECT.getByName("one").ping();
      const service = await env.SERVICE.ping();
      const outbound = await fetch(env.OUTBOUND);
      let blocked = false;
      try { await fetch(env.COLLECTOR); } catch { blocked = true; }
      return Response.json({ object, service, blocked, traceparent: await outbound.text() });
    }
    return new Response("ok");
  },
};
