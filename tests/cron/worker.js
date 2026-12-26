// `schedule.ts` is js/system/schedule.ts, which tests/e2e.sh puts beside this file.
import { DurableObject } from "cloudflare:workers";
import { _nextRun, _parseCron } from "./schedule.ts";

export class Runs extends DurableObject {
  add(run) { const all = this.all(); all.push(run); this.ctx.storage.kv.put("all", all); return all.length; }
  all() { return this.ctx.storage.kv.get("all") ?? []; }
}

// Expression, a moment, and the next run after it. 1 is Sunday; 27 December 2026 is one.
const NEXT = [
  ["* * * * *", "2026-12-23T12:34:20Z", "2026-12-23T12:35"],
  ["* * * * *", "2026-12-23T12:34:00Z", "2026-12-23T12:35"],
  ["5,10,15 * * * *", "2026-12-23T12:10Z", "2026-12-23T12:15"],
  ["*/15 * * * *", "2026-12-31T23:50Z", "2027-01-01T00:00"],
  ["10-40/20 9-17 * * *", "2026-12-23T17:30Z", "2026-12-24T09:10"],
  ["0 12 * JAN mon", "2026-06-01T00:00Z", "2027-01-04T12:00"],
  ["0 0 * * 1", "2026-12-26T00:00Z", "2026-12-27T00:00"],
  ["0 0 * * TUE-THU", "2026-12-25T00:00Z", "2026-12-29T00:00"],
  ["0 0 1 * 1", "2026-01-02T00:00Z", "2026-01-04T00:00"],
  ["59 23 L * *", "2027-02-01T00:00Z", "2027-02-28T23:59"],
  ["0 0 L-2 * *", "2026-12-01T00:00Z", "2026-12-29T00:00"],
  ["0 0 LW * *", "2027-01-01T12:00Z", "2027-01-29T00:00"],
  ["0 9 15W * *", "2026-08-01T00:00Z", "2026-08-14T09:00"],
  ["0 9 1W * *", "2026-08-01T00:00Z", "2026-08-03T09:00"],
  ["0 0 * * 1#3", "2026-12-01T00:00Z", "2026-12-20T00:00"],
  ["0 0 * * 6L", "2026-12-01T00:00Z", "2026-12-25T00:00"],
  ["0 0 29 2 *", "2096-03-01T00:00Z", "2104-02-29T00:00"],
];
const WRONG = ["60 * * * *", "*/0 * * * *", "* * * *", "x * * * *", "5-3 * * * *", "1-2-3 * * * *", "1/2/3 * * * *", "0 0 * * 0", "0 0 * * 8", "0 0 32 * *", "0 0 31 2 *", "0 0 * * 1#6", ""];

const checks = () => {
  const results = {};
  for (const [cron, now, want] of NEXT) {
    const got = new Date(_nextRun(_parseCron(cron), Date.parse(now))).toISOString();
    results[cron + " after " + now] = got === want + ":00.000Z" ? "ok" : "got " + got;
  }
  for (const cron of WRONG) {
    let result = "was accepted";
    try { _parseCron(cron); } catch (e) { result = e.message.includes("\"" + cron + "\"") ? "ok" : e.message; }
    results["\"" + cron + "\" is refused"] = result;
  }
  return results;
};

export default {
  async scheduled(controller, env) {
    const runs = await env.RUNS.getByName("runs").add([controller.cron, controller.scheduledTime % 60000]);
    if (runs === 1) throw new Error("the first run fails");
  },
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/service-cron") return new Response(await env.SHARED.get("trigger"));
    return Response.json(new URL(request.url).pathname === "/runs" ? await env.RUNS.getByName("runs").all() : checks());
  },
};
