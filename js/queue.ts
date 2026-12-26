// Queues: the binding that sends, and the batches a consumer gets. js/system/queue.ts keeps the
// messages, as { type, body, size, delay } with the body as text.

const _MAX_MESSAGE = 131072;
const _MAX_BATCH = 262144;
const _MAX_BATCH_COUNT = 100;
const _MAX_DELAY = 86400;

const _delaySeconds = (delay: unknown): number => {
  if (!Number.isInteger(delay) || (delay as number) < 0 || (delay as number) > _MAX_DELAY) {
    throw new RangeError("delaySeconds must be a whole number from 0 to " + _MAX_DELAY);
  }
  return delay as number;
};

/// A message ready to send: its content type, its body as text, its size, and its delay.
interface PackedMessage {
  type: unknown;
  body: string;
  size: number;
  delay: unknown;
}
const _packMessage = (value: unknown, type: unknown, delay: unknown): PackedMessage => {
  _delaySeconds(delay);
  if (type === "bytes") {
    if (!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value)) throw new TypeError("A \"bytes\" message must be a buffer");
    const bytes = _view(value);
    return { type, body: bytes.toBase64(), size: bytes.length, delay };
  }
  if (type === "text" && typeof value !== "string") throw new TypeError("A \"text\" message must be a string");
  const body = type === "text" ? value : type === "json" ? JSON.stringify(value) : type === "v8" ? _encode(value) : undefined;
  if (typeof body !== "string") throw new TypeError("Cannot send this body as contentType " + type);
  return { type, body, size: new TextEncoder().encode(body).length, delay };
};
const _unpackMessage = ({ type, body }: { type: unknown; body: string }): unknown =>
  type === "bytes" ? Uint8Array.fromBase64(body).buffer : type === "text" ? body : type === "json" ? JSON.parse(body) : _decode(body);

interface QueueSendOptions {
  contentType?: unknown;
  delaySeconds?: unknown;
}
interface QueueMessageInput {
  body: unknown;
  contentType?: unknown;
  delaySeconds?: unknown;
}
_BINDINGS.queue = ({ queue, delivery_delay = 0 }: { queue: string; delivery_delay?: unknown }): unknown => {
  const stub = _systemStub("$Queue", queue, ["push"]);
  _delaySeconds(delivery_delay);
  const send = async (messages: PackedMessage[]): Promise<void> => {
    let total = 0;
    for (const { size } of messages) {
      if (size > _MAX_MESSAGE) throw new RangeError("A queue message holds at most 128 KB");
      total += size;
    }
    if (messages.length > _MAX_BATCH_COUNT) throw new RangeError("sendBatch() takes at most 100 messages");
    if (total > _MAX_BATCH) throw new RangeError("sendBatch() takes at most 256 KB");
    if (messages.length > 0) await stub.push(messages);
  };
  return {
    send: async (body: unknown, { contentType = "json", delaySeconds = delivery_delay }: QueueSendOptions = {}): Promise<void> =>
      await send([_packMessage(body, contentType, delaySeconds)]),
    sendBatch: async (messages: unknown, options: QueueSendOptions = {}): Promise<void> => await send(Array.from(messages as QueueMessageInput[], (m) =>
      _packMessage(m.body, m.contentType ?? "json", m.delaySeconds ?? options.delaySeconds ?? delivery_delay))),
  };
};

/// A message a queue consumer gets: its id, when it was sent, its attempts, and its body.
interface QueueMessage {
  id: unknown;
  sent: string | number;
  attempts: unknown;
  type: unknown;
  body: string;
}
// A direct call through a service binding has no queue to store the messages in.
const _queueArgs = (name: unknown, messages: unknown): [string, QueueMessage[]] => {
  if (typeof name !== "string") throw new TypeError("Failed to execute 'queue' on 'Fetcher': parameter 1 is not of type 'string'.");
  if (!Array.isArray(messages)) throw new TypeError("Failed to execute 'queue' on 'Fetcher': parameter 2 is not of type 'Array'.");
  return [name, messages.map(({ id, timestamp, attempts, body }) => {
    const sent = timestamp instanceof Date ? timestamp.getTime() : timestamp;
    if (typeof sent !== "number") throw new TypeError("Incorrect type for the 'timestamp' field on 'ServiceBindingQueueMessage': the provided value is not of type 'date'.");
    if (!Number.isInteger(attempts)) throw new TypeError("The value cannot be converted because it is not an integer.");
    if (body === undefined) throw new TypeError("Expected one of body or serializedBody for each message");
    return { id: String(id), sent, attempts, type: "v8", body: _encode(body) };
  })];
};

type QueueDecision = number | null;
const _queueDecide = new WeakMap<object, (outcome: QueueDecision) => void>();
const _queueDecideAll = new WeakMap<object, (outcome: QueueDecision) => void>();
const _queueDelayOf = (options?: QueueSendOptions): number => options?.delaySeconds === undefined ? -1 : _delaySeconds(options.delaySeconds);

class _QueueMessage {
  declare id: unknown;
  declare timestamp: Date;
  declare attempts: unknown;
  declare body: unknown;
  constructor(message: QueueMessage, decide: (outcome: QueueDecision) => void) {
    this.id = message.id;
    this.timestamp = new Date(message.sent);
    this.attempts = message.attempts;
    this.body = _unpackMessage(message);
    _queueDecide.set(this, decide);
  }
  ack(): void { _queueDecide.get(this)?.(null); }
  retry(options?: QueueSendOptions): void { _queueDecide.get(this)?.(_queueDelayOf(options)); }
}

class _QueueBatch {
  declare queue: unknown;
  declare messages: _QueueMessage[];
  declare metadata: { metrics: { backlogCount: number; backlogBytes: number; oldestMessageTimestamp: Date } };
  constructor(queue: unknown, messages: _QueueMessage[], decideAll: (outcome: QueueDecision) => void) {
    this.queue = queue;
    this.messages = messages;
    const oldest = messages.length > 0 ? messages[0].timestamp : new Date(0);
    this.metadata = { metrics: { backlogCount: 0, backlogBytes: 0, oldestMessageTimestamp: oldest } };
    _queueDecideAll.set(this, decideAll);
  }
  ackAll(): void { _queueDecideAll.get(this)?.(null); }
  retryAll(options?: QueueSendOptions): void { _queueDecideAll.get(this)?.(_queueDelayOf(options)); }
}

// The first decision about a message stands. One with none follows the handler's outcome.
const _deliverQueue = async (target: WorkerHandlers | null | undefined, ctx: WorkerContext, queue: unknown, sent: QueueMessage[]) => {
  if (typeof target?.queue !== "function") throw new Error("The main module has no queue handler");
  const decisions: (QueueDecision | undefined)[] = sent.map(() => undefined);
  let all: QueueDecision | undefined;
  const messages = sent.map((message, i) => new _QueueMessage(message, (outcome) => {
    if (all === undefined && decisions[i] === undefined) decisions[i] = outcome;
  }));
  const batch = new _QueueBatch(queue, messages, (outcome) => { if (all === undefined) all = outcome; });
  const waiting: unknown[] = [];
  ctx.waitUntil = (work) => { waiting.push(work); };
  let failed = false;
  try {
    await target.queue(batch, _env, ctx);
    await Promise.all(waiting);
  } catch (e) {
    console.error("Uncaught in queue", e);
    failed = true;
  }
  return { decisions, all, failed };
};

// The built-in queue needs one delay per message, null when done and -1 for its own delay.
_WORKER_EVENTS.queue = async (target, ctx, queue, sent) => {
  const { decisions, all, failed } = await _deliverQueue(target, ctx, queue, sent as QueueMessage[]);
  const fallback = all === undefined ? (failed ? -1 : null) : all;
  return decisions.map((decision) => decision === undefined ? fallback : decision);
};

// A service binding reports the decisions the handler made, including those for the whole batch.
const _serviceQueue = async (target: WorkerHandlers | null | undefined, ctx: WorkerContext, queue: string, sent: QueueMessage[]) => {
  const { decisions, all, failed } = await _deliverQueue(target, ctx, queue, sent);
  const delay = (n: number) => n < 0 ? {} : { delaySeconds: n };
  const retryBatch = typeof all === "number" ? { retry: true, ...delay(all) } : { retry: false };
  const explicitAcks = sent.filter((_, i) => decisions[i] === null).map((message) => message.id);
  const retryMessages = decisions.flatMap((n, i) => typeof n === "number" ? [{ msgId: sent[i].id, ...delay(n) }] : []);
  return { outcome: failed ? "exception" : "ok", ackAll: all === null, retryBatch, explicitAcks, retryMessages };
};
