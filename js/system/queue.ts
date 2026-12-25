// The object behind each queue. A message stays in its table until a batch with it was handled, so
// it is delivered at least once. The alarm delivers one batch at a time; if this cell stops in the
// middle, the alarm fires again.

const _RETENTION_MS = 4 * 86400000;
// When a delivery is made again whose cell stopped before it ended.
const _REDELIVER_MS = 30000;

/// How one queue delivers: batch sizes, timeouts, retries, and the dead-letter queue.
interface QueueConsumer {
  to: string;
  size: number;
  timeout: number;
  retries: number;
  delay: number;
  dead: unknown;
}
_SYSTEM.$Queue = class $Queue extends DurableObject {
  declare _queue: string;
  declare _consumer: QueueConsumer | null;
  constructor(ctx: DurableObjectCtx, env: Env) {
    super(ctx, env);
    this._queue = ctx.id.name as string;
    this._consumer = null;
    const found = _config.consumers.find(({ consumer }) => consumer.queue === this._queue);
    if (found) {
      const { max_batch_size = 10, max_batch_timeout = 5, max_retries = 3, retry_delay = 0, dead_letter_queue } = found.consumer;
      this._consumer = { to: found.to, size: max_batch_size, timeout: max_batch_timeout * 1000, retries: max_retries, delay: retry_delay, dead: dead_letter_queue };
    }
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS messages(n INTEGER PRIMARY KEY, id TEXT NOT NULL, type TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS messages_due ON messages(due)");
  }

  async push(messages: PackedMessage[]): Promise<void> {
    const now = Date.now();
    this._sql("DELETE FROM messages WHERE sent < ?", now - _RETENTION_MS);
    for (const { type, body, delay } of messages) {
      this._sql("INSERT INTO messages(id, type, body, sent, due, attempts) VALUES (?, ?, ?, ?, ?, 0)",
        crypto.randomUUID().replaceAll("-", ""), type, body, now, now + (delay as number) * 1000);
    }
    await this._schedule();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    if (!this._consumer || this._nextBatch() > now) return await this._schedule();
    await this.ctx.storage.setAlarm(now + _REDELIVER_MS);
    // Counted before the delivery: a batch that takes the worker's cell down is an attempt too.
    const batch = this._sql("SELECT n, id, type, body, sent, attempts + 1 AS attempts FROM messages WHERE due <= ? ORDER BY due, n LIMIT ?", now, this._consumer.size);
    for (const { n } of batch) this._sql("UPDATE messages SET attempts = attempts + 1 WHERE n = ?", n);
    let outcomes: unknown[];
    try {
      outcomes = await _callWorker(this._consumer.to, "queue", this._queue, batch) as unknown[];
    } catch (e) {
      console.error("The queue " + this._queue + " could not be delivered", e);
      outcomes = batch.map(() => -1);
    }
    const { retries, delay, dead } = this._consumer;
    const failed = batch.filter((message, i) => outcomes[i] !== null && (message.attempts as number) > retries);
    // Kept there before it is deleted here: twice is allowed, never is not.
    if (dead !== undefined && failed.length > 0) await _systemStub("$Queue", dead as string, ["push"]).push(failed.map(({ type, body }) => ({ type, body, delay: 0 })));
    batch.forEach((message, i) => {
      if (outcomes[i] === null || failed.includes(message)) this._sql("DELETE FROM messages WHERE n = ?", message.n);
      else this._sql("UPDATE messages SET due = ? WHERE n = ?", Date.now() + ((outcomes[i] as number) < 0 ? delay : (outcomes[i] as number)) * 1000, message.n);
    });
    await this._schedule();
  }

  _sql(query: unknown, ...values: unknown[]): SqlRow[] { return this.ctx.storage.sql.exec(query, ...values).toArray(); }

  // When the next batch should go: once it is full, or its first message waited long enough.
  _nextBatch(): number {
    if (this._consumer === null) return Infinity;
    const [first] = this._sql("SELECT due FROM messages ORDER BY due LIMIT 1");
    const [last] = this._sql("SELECT due FROM messages ORDER BY due LIMIT 1 OFFSET ?", this._consumer.size - 1);
    return Math.min(first ? (first.due as number) + this._consumer.timeout : Infinity, last ? (last.due as number) : Infinity);
  }

  async _schedule(): Promise<void> {
    const at = this._nextBatch();
    if (at === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }
};
