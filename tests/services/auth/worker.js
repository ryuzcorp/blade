import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class Vault extends DurableObject {
  async record(action) {
    const count = ((await this.ctx.storage.get("count")) ?? 0) + 1;
    await this.ctx.storage.put("count", count);
    await this.ctx.storage.put("last", action);
    return count;
  }
}

// These two classes are bound only in the other Worker.
export class Remote extends DurableObject {
  add() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
  fetch() {
    return Response.json([this.env.ROLE, this.ctx.id.name, this.ctx.storage.kv.get("n"), this.ctx.props]);
  }
  alarm() { throw new Error("alarm called"); }
  webSocketMessage() { throw new Error("webSocketMessage called"); }
}

export class Plain {
  fetch() { return new Response("plain"); }
  read() { return "private"; }
}

export class Admin extends WorkerEntrypoint {
  async role() {
    const role = this.ctx.props.role;
    this.ctx.props.role = "changed";
    await scheduler.wait(5);
    return [this.env.ROLE, role, this.ctx.props.role];
  }
  async fetch() { return Response.json(await this.role()); }
  async loopback() {
    const local = this.ctx.exports.Admin;
    const props = { role: new Map([["who", "guest"]]) };
    const guest = local({ props });
    props.role.set("who", "changed");
    const [first, second, direct] = await Promise.all([guest.role(), guest.role(), local.role()]);
    return [first[1].get("who"), second[1].get("who"), direct[1] ?? null, this.ctx.props.role];
  }
  async issue(user, bytes) {
    return { user, secret: this.env.SECRET, bytes: [...bytes] };
  }
  async verify(token) {
    return `valid:${token}:${this.env.SECRET}`;
  }
  async audit(action) {
    const count = await this.env.VAULT.getByName("audit").record(action);
    const callback = await this.env.GATEWAY.callback(this.env.ROLE);
    return { count, callback };
  }
  async readShared(key) {
    return await this.env.SHARED.get(key);
  }
}

export default {
  async queue(batch, env, ctx) {
    ctx.waitUntil(env.SHARED.put("job", JSON.stringify([env.ROLE, batch.queue, batch.messages[0].body, ctx.props])));
  },
  async scheduled(controller, env, ctx) {
    if (controller.cron === "* * * * *") {
      await env.SHARED.put("trigger", JSON.stringify([env.ROLE, controller.cron, controller.scheduledTime % 60000, ctx.props]));
    } else {
      await env.SHARED.put("last-cron", `${controller.cron}:${controller.scheduledTime}:${ctx.props.role}`);
    }
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/props") {
      const role = ctx.props.role;
      ctx.props.role = "changed";
      await scheduler.wait(5);
      return Response.json([env.ROLE, role, ctx.props.role]);
    }
    if (url.pathname === "/who") {
      return Response.json({ role: env.ROLE, secret: env.SECRET });
    }
    if (url.pathname === "/echo-stream") {
      return new Response(request.body, { headers: { "x-from": env.ROLE } });
    }
    return new Response("not found", { status: 404 });
  },
};
