import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
  add() {
    this.n = (this.n ?? 0) + 1;
    return this.n;
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/client") {
      const { httpProtocol, tlsVersion, tlsCipher } = request.cf;
      return Response.json([request.headers.get("cf-connecting-ip"), new URL(request.url).protocol, httpProtocol, tlsVersion, tlsCipher]);
    }
    if (path === "/ws") {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.addEventListener("message", ({ data }) => server.send(request.url + " " + data));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === "/count") return new Response(String(await env.COUNTER.getByName("same").add()));
    if (path === "/echo") return new Response(request.body, { headers: { "x-token": request.headers.get("x-token") } });
    if (path === "/slow") return new Response(request.body);
    return new Response(request.url);
  },
};
