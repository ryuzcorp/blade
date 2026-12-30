export default {
  async fetch(request, env) {
    if (request.headers.get("upgrade") === "websocket") {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.addEventListener("message", ({ data }) => server.send(env.NAME + ":" + data));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (new URL(request.url).pathname === "/internal") {
      if (env.AUTH) return env.AUTH.fetch(request, { cf: { answer: 42 } });
      return Response.json([env.NAME, request.cf.answer]);
    }
    return new Response(env.NAME);
  },
};
