// The one object behind the app's cron triggers. It keeps the next run, whose alarm it sets.
// A run that was due while blade was stopped happens once, when it starts again.

const _CRON_TRIES = 4;
// When a run is made again whose cell stopped before it ended.
const _RERUN_MS = 60000;

/// A planned cron run: when, which triggers, and how many tries it took.
interface CronRun {
  at: number;
  crons: CronTrigger[];
  tries: number;
}
_SYSTEM.$Cron = class $Cron extends DurableObject {
  constructor(ctx: DurableObjectCtx, env: Env) {
    super(ctx, env);
    // The triggers may have changed since the run was planned.
    ctx.blockConcurrencyWhile(async (): Promise<void> => {
      const planned = ctx.storage.kv.get("run") as { triggers?: unknown } | null;
      if (planned?.triggers !== JSON.stringify(_config.crons) || await ctx.storage.getAlarm() === null) await this._plan();
    });
  }

  async _plan(): Promise<void> {
    const { storage } = this.ctx;
    const now = Date.now();
    const next = _config.crons.map((trigger) => ({ trigger, at: _nextRun(_parseCron(trigger.cron), now) }));
    if (next.length === 0) return await storage.deleteAlarm();
    const at = Math.min(...next.map((run) => run.at as number));
    storage.kv.put("run", { at, crons: next.filter((run) => run.at === at).map((run) => run.trigger), tries: 0, triggers: JSON.stringify(_config.crons) });
    await storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    const { storage } = this.ctx;
    const run = storage.kv.get("run") as CronRun;
    if (run.tries >= _CRON_TRIES) return await this._plan();
    run.tries++;
    storage.kv.put("run", run);
    await storage.setAlarm(Date.now() + _RERUN_MS);
    const over = await Promise.all(run.crons.map(({ to, cron }) => _callWorker(to, "scheduled", cron, run.at).catch((e) => {
      console.error("The cron trigger " + cron + " could not be run", e);
      return false;
    })));
    run.crons = run.crons.filter((_, i) => !over[i]);
    if (run.crons.length === 0 || run.tries >= _CRON_TRIES) return await this._plan();
    storage.kv.put("run", run);
    await storage.setAlarm(Date.now() + 1000 * 2 ** run.tries);
  }
};
