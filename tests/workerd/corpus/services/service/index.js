import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class Log extends DurableObject {
  async add() {
    const n = (await this.ctx.storage.get("n") ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
  async fetch() { return Response.json([this.env.WHO, this.ctx.id.name, await this.ctx.storage.get("n"), this.ctx.props]); }
}

export class Admin extends WorkerEntrypoint {
  queue(batch) {
    if (this.ctx.props.role === batch.messages[0].body) batch.messages[0].ack();
    batch.retryAll({ delaySeconds: 2 });
  }
  role() { return this.ctx.props.role; }
  fetch() { return Response.json(this.ctx.props); }
}

export default {
  fetch(_, env, ctx) { return Response.json([env.WHO, ctx.props]); },
  queue(batch, env, ctx) {
    if (env.WHO === batch.queue && ctx.props.role === batch.messages[0].body) batch.ackAll();
  },
};
