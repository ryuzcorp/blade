import { WorkerEntrypoint } from "cloudflare:workers";

export class Local extends WorkerEntrypoint {
  read() { return this.ctx.props; }
  fetch() { return Response.json(this.ctx.props); }
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/object") {
      const stub = env.LOG.getByName("log");
      const n = await stub.add();
      return Response.json([stub.id.equals(env.LOG.idFromName("log")), stub.name, n, await (await stub.fetch("https://log/")).json()]);
    }
    if (path === "/queue") {
      const message = { id: "one", timestamp: new Date(123), attempts: 1, body: "reader" };
      return Response.json([await env.AUTH.queue("auth", [message]), await env.ADMIN.queue("auth", [{ ...message, body: "admin" }])]);
    }
    if (path === "/props") {
      return Response.json([ctx.props, await env.ADMIN.role(), await (await env.ADMIN.fetch("https://auth/")).json(),
        await (await env.AUTH.fetch("https://auth/")).json()]);
    }
    const local = ctx.exports.Local;
    const props = { user: { role: "guest" } };
    const guest = local({ props });
    props.user.role = "admin";
    const results = [typeof local, typeof guest, await local.read(), await guest.read(), await (await guest.fetch("https://local/")).json()];
    for (const options of [null, 1, { props: null }, { props: 1 }, { props: [2] }]) {
      try { results.push(await local(options).read()); } catch (e) { results.push([e.name, e.message]); }
    }
    return Response.json(results);
  },
};
