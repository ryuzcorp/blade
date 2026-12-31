// The JavaScript side of a Worker written in Blood (`pkg/worker`): `handlers` makes the default export of
// one, `object` a Durable Object class. It runs on BLADE and on Cloudflare, and knows no binding by name:
// Blood calls methods of the host's objects through `worker_call` and `worker_wait`, and what is not
// plain data stays here as a handle, a place in `Activation.#handles`.
//
// The module's export `worker` is a loop that asks for one event after the other. WebAssembly's
// JavaScript Promise Integration suspends it where it waits, so to Blood every call is an ordinary one.

declare namespace WebAssembly {
  class Module {}
  class Instance {
    constructor(module: Module, imports: object);
    readonly exports: { memory: { buffer: ArrayBuffer }; worker(): void };
  }
  const Suspending: new (wait: (...args: number[]) => Promise<number>) => object;
  function promising(run: () => void): () => Promise<void>;
}
declare const caches: { default: object; open(name: string): Promise<object> };

type Run = <T>(work: () => T) => T;
type Dict = Record<string, unknown>;
type Method = (...args: unknown[]) => unknown;

/** What this file uses of a handler's `ctx` and of a Durable Object's. */
interface Context { waitUntil(work: Promise<unknown>): void; abort?(reason: string): void; storage?: object }

interface Options {
  /**
   * Keeps an instance's loop running between events, and says how to run a call in the asynchronous
   * context of the event it is for: `() => AsyncLocalStorage.snapshot()`. Without it every event starts
   * the loop anew, as Cloudflare does not let one request wake what another one suspended.
   */
  keep?: () => Run;
}

interface Event {
  value: unknown;
  env: unknown;
  run: Run;
  /** How many handles there were before the event: those it adds end with it. */
  handles: number;
  answer: PromiseWithResolvers<unknown>;
  /** Settles once the module is done with the event, which may be after its answer. */
  done: PromiseWithResolvers<void>;
}

const _text = new TextEncoder();
const _decoder = new TextDecoder();

// One byte says what a value is: 0 null, 1 false, 2 true, 3 a number (float64), 4 text and 5 bytes (length,
// bytes), 6 a list (count, values), 7 an object (count, then key and value), 8 a handle. Lengths, counts and
// handles are uint32; all numbers are little endian. `pkg/worker/value.blood` is the other side.

class Writer {
  bytes = new Uint8Array(1024);
  length = 0;
  #view = new DataView(this.bytes.buffer);
  #handle: (value: object) => number;

  constructor(handle: (value: object) => number) { this.#handle = handle; }

  #reserve(count: number): number {
    const at = this.length;
    this.length += count;
    if (this.length > this.bytes.length) {
      const grown = new Uint8Array(Math.max(this.length, this.bytes.length * 2));
      grown.set(this.bytes);
      this.bytes = grown;
      this.#view = new DataView(grown.buffer);
    }
    return at;
  }

  // The place comes first: making room may replace the buffer.
  #tag(tag: number): void {
    const at = this.#reserve(1);
    this.bytes[at] = tag;
  }

  #u32(value: number): void {
    const at = this.#reserve(4);
    this.#view.setUint32(at, value, true);
  }

  #f64(value: number): void {
    const at = this.#reserve(8);
    this.#view.setFloat64(at, value, true);
  }

  #string(value: string): void {
    const at = this.#reserve(4 + value.length * 3);
    const { written } = _text.encodeInto(value, this.bytes.subarray(at + 4));
    this.#view.setUint32(at, written, true);
    this.length = at + 4 + written;
  }

  write(value: unknown): void {
    if (value === null || value === undefined) this.#tag(0);
    else if (typeof value === "boolean") this.#tag(value ? 2 : 1);
    else if (typeof value === "number") { this.#tag(3); this.#f64(value); }
    else if (typeof value === "string") { this.#tag(4); this.#string(value); }
    else if (typeof value === "bigint") { this.#tag(4); this.#string(String(value)); }
    else if (value instanceof Date) this.write(value.getTime());
    else if (value instanceof ArrayBuffer) this.#raw(new Uint8Array(value));
    else if (ArrayBuffer.isView(value)) this.#raw(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    else if (Array.isArray(value)) {
      this.#tag(6);
      this.#u32(value.length);
      for (const item of value) this.write(item);
    } else if (typeof value === "object" && _isPlain(value)) {
      const entries = Object.entries(value);
      this.#tag(7);
      this.#u32(entries.length);
      for (const [key, item] of entries) { this.#string(key); this.write(item); }
    } else { this.#tag(8); this.#u32(this.#handle(value)); }
  }

  #raw(value: Uint8Array): void {
    this.#tag(5);
    this.#u32(value.length);
    const at = this.#reserve(value.length);
    this.bytes.set(value, at);
  }
}

/** Whether `value` is only data. An object with methods, as a binding may be, is not. */
function _isPlain(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) && !Object.values(value).some((item) => typeof item === "function");
}

/** Reads the arguments of a call out of the module's memory. */
class Reader {
  #bytes: Uint8Array;
  #view: DataView;
  #at = 0;
  #handles: unknown[];

  constructor(bytes: Uint8Array, handles: unknown[]) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    this.#handles = handles;
  }

  #u32(): number { this.#at += 4; return this.#view.getUint32(this.#at - 4, true); }

  #part(): Uint8Array {
    const length = this.#u32();
    this.#at += length;
    return this.#bytes.subarray(this.#at - length, this.#at);
  }

  read(): unknown {
    switch (this.#bytes[this.#at++]) {
      case 1: return false;
      case 2: return true;
      case 3: this.#at += 8; return this.#view.getFloat64(this.#at - 8, true);
      case 4: return _decoder.decode(this.#part());
      case 5: return this.#part().slice();
      case 6: return Array.from({ length: this.#u32() }, () => this.read());
      case 7: {
        const object: Dict = {};
        for (let left = this.#u32(); left > 0; left--) object[_decoder.decode(this.#part())] = this.read();
        return object;
      }
      case 8: return this.#handles[this.#u32()];
      default: return null;
    }
  }
}

/** One instance of the module: the loop of a Durable Object, or one that answers a Worker's events. */
class Activation {
  isBroken = false;
  #exports: WebAssembly.Instance["exports"];
  #keep: (() => Run) | undefined;
  #handles: unknown[] = [null];
  #answer = new Writer((value) => this.#handles.push(value) - 1);
  #queue: Event[] = [];
  #event: Event | null = null;
  #wake: (() => void) | null = null;
  #isRunning = false;
  /** What Blood calls on no handle; any other name there is a global function's. */
  #own: Record<string, Method>;

  /** `className` and `context` are a Durable Object's. */
  constructor(module: WebAssembly.Module, keep: (() => Run) | undefined, env?: unknown, className = "", context?: Context) {
    this.#keep = keep;
    this.#own = {
      start: () => [className, context, context?.storage],
      next: () => this.#next(),
      answer: (body, status, headers, webSocket) =>
        this.#event!.answer.resolve(new Response(body as string, { status, headers, webSocket } as ResponseInit)),
      settle: (value) => this.#event!.answer.resolve(value),
      refuse: (message) => this.#event!.answer.reject(new Error(String(message))),
      binding: (name) => ((this.#event?.env ?? env) as Dict)[String(name)],
      new: (name, ...args) => Reflect.construct((globalThis as Dict)[String(name)] as new () => object, args),
      list: (items) => Array.from(items as Iterable<unknown>),
      release: (handle) => { this.#handles[Number(handle)] = null; },
      log: (text) => console.log(text),
      error: (text) => console.error(text),
      now: () => performance.now(),
      time: () => Date.now(),
      random: (count) => crypto.getRandomValues(new Uint8Array(Number(count))),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Number(ms))),
      cache: (name) => (name === undefined || name === null ? caches.default : caches.open(String(name))),
      email: (from, to, raw) => {
        const body = raw instanceof Uint8Array
          ? new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(raw); controller.close(); } })
          : String(raw);
        return import("cloudflare:email").then(({ EmailMessage }) => new EmailMessage(String(from), String(to), body));
      },
    };
    const suspending = (...at: number[]): Promise<number> => (this.#event?.run ?? _plainly)(async () => {
      try { return this.#give(await this.#call(...at)); } catch (error) { return this.#fail(error); }
    });
    this.#exports = new WebAssembly.Instance(module, {
      env: {
        worker_call: (...at: number[]) => {
          try { return this.#give(this.#call(...at)); } catch (error) { return this.#fail(error); }
        },
        worker_wait: new WebAssembly.Suspending(suspending),
        worker_take: (at: number) => {
          const { bytes, length } = this.#answer;
          this.#memory(at, length).set(bytes.subarray(0, length));
          if (length > 65536) this.#answer.bytes = new Uint8Array(0);
        },
      },
    }).exports;
  }

  get size(): number { return this.#exports.memory.buffer.byteLength; }

  /** Hands the module an event, and answers with its answer. */
  send(value: unknown, env: unknown, context: Context): Event {
    const event: Event = {
      value, env, run: this.#keep?.() ?? _plainly, handles: 0, answer: Promise.withResolvers(), done: Promise.withResolvers(),
    };
    context.waitUntil(event.done.promise);
    this.#queue.push(event);
    if (this.#wake) this.#wake();
    else if (!this.#isRunning) void this.#run();
    return event;
  }

  async #run(): Promise<void> {
    this.#isRunning = true;
    try {
      await WebAssembly.promising(this.#exports.worker)();
    } catch (error) {
      // A trap: a module built with `--symbols` names itself in the error's stack. The memory is not to be used again.
      this.isBroken = true;
      for (const event of [this.#event, ...this.#queue]) { event?.answer.reject(error); event?.done.resolve(); }
    }
    this.#isRunning = false;
    this.#finish();
  }

  async #next(): Promise<unknown> {
    if (this.#event && !this.#keep) return null;
    this.#finish();
    if (this.#queue.length === 0) {
      await new Promise<void>((resolve) => { this.#wake = resolve; });
      this.#wake = null;
    }
    this.#event = this.#queue.shift()!;
    this.#event.handles = this.#handles.length;
    return this.#event.value;
  }

  #finish(): void {
    if (!this.#event) return;
    this.#handles.length = this.#event.handles;
    this.#event.answer.resolve(undefined);
    this.#event.done.resolve();
    this.#event = null;
  }

  #memory(at: number, length: number): Uint8Array {
    return new Uint8Array(this.#exports.memory.buffer, at >>> 0, length);
  }

  /** Calls a method of a handle, or reads a property; handle 0 stands for `#own` and the global object. */
  #call(...[target, nameAt, nameLength, argsAt, argsLength]: number[]): unknown {
    const name = _decoder.decode(this.#memory(nameAt, nameLength));
    const args = new Reader(this.#memory(argsAt, argsLength), this.#handles).read() as unknown[];
    const receiver = (target !== 0 ? this.#handles[target >>> 0] : name in this.#own ? this.#own : globalThis) as Dict;
    const member = receiver[name];
    return typeof member === "function" ? (member as Method).apply(receiver, args) : member;
  }

  /** Writes the answer to a call for the module to take: whether there was an error, and what came back. */
  #give(value: unknown): number { return this.#write(false, value); }
  #fail(error: unknown): number { return this.#write(true, ..._error(error)); }

  #write(...values: unknown[]): number {
    this.#answer.length = 0;
    for (const value of values) this.#answer.write(value);
    return this.#answer.length;
  }
}

const _plainly: Run = (work) => work();

function _error(error: unknown): [string, string] {
  return error instanceof Error ? [error.name, error.message] : ["Error", String(error)];
}

// What idle instances may hold together, about. WebAssembly memory never shrinks, so fewer large ones stay than small ones.
const _MAX_IDLE_BYTES = 32 << 20;

/** The handlers of a Worker whose module is `module`: its default export. */
export function handlers(module: WebAssembly.Module, options: Options = {}): object {
  const idle: Activation[] = [];
  const send = (value: unknown, env: unknown, context: Context): Promise<unknown> => {
    // An event may come while others still wait for something: each has an instance to itself.
    const activation = idle.pop() ?? new Activation(module, options.keep);
    const event = activation.send(value, env, context);
    void event.done.promise.then(() => { if (!activation.isBroken && idle.length * activation.size < _MAX_IDLE_BYTES) idle.push(activation); });
    return event.answer.promise;
  };
  return {
    fetch: (request: Request, env: unknown, context: Context) => send(_request(request), env, context),
    scheduled: (event: { cron: string; scheduledTime: number }, env: unknown, context: Context) =>
      send(["scheduled", event.cron, event.scheduledTime], env, context),
    queue: (batch: { queue: string; messages: { id: string; body: unknown; timestamp: Date; attempts: number }[] }, env: unknown, context: Context) =>
      send(["queue", batch.queue, batch.messages.map((m) => [m, m.id, m.body, m.timestamp, m.attempts])], env, context),
    email: (message: { from: string; to: string; headers: Headers; raw: unknown }, env: unknown, context: Context) =>
      send(["email", message, message.from, message.to, [...message.headers]], env, context),
    tail: (events: { event: unknown; eventTimestamp: number; scriptName: string | null; entrypoint?: string; logs: { timestamp: number; level: string; message: unknown }[]; exceptions: { timestamp: number; name: string; message: string }[]; outcome: string; truncated: boolean; cpuTime: number; wallTime: number }[], env: unknown, context: Context) =>
      send(["tail", events.map((e) => [
        _tailEvent(e.event),
        e.eventTimestamp,
        e.scriptName,
        e.entrypoint ?? "",
        e.logs.map((l) => ({ timestamp: l.timestamp, level: l.level, message: l.message })),
        e.exceptions.map((x) => ({ timestamp: x.timestamp, name: x.name, message: x.message })),
        e.outcome,
        e.truncated,
        e.cpuTime,
        e.wallTime,
      ])], env, context),
  };
}

function _tailEvent(event: unknown): unknown {
  if (!event || typeof event !== "object") return event;
  // Host objects are handles in Blood, so copy each event into plain data.
  const info: Dict = { ...event };
  const req = (event as { request?: { url?: unknown; method?: unknown; headers?: unknown } }).request;
  if (req && typeof req === "object") info.request = { url: req.url, method: req.method, headers: req.headers };
  const res = (event as { response?: { status?: unknown } }).response;
  if (res && typeof res === "object") info.response = { status: res.status };
  return info;
}

/** The Durable Object class that the module knows as `className`. */
export function object(module: WebAssembly.Module, className: string, options: Options = {}): new (context: Context, env: unknown) => object {
  // All events of an object share a context, so its loop always goes on.
  const keep = options.keep ?? (() => _plainly);
  return class {
    #activation: Activation;
    #context: Context;
    #env: unknown;

    constructor(context: Context, env: unknown) {
      this.#activation = new Activation(module, keep, env, className, context);
      this.#context = context;
      this.#env = env;
    }

    async #send(value: unknown): Promise<unknown> {
      try {
        return await this.#activation.send(value, this.#env, this.#context).answer.promise;
      } catch (error) {
        // What the struct held is lost with its instance: the next event makes a new object.
        if (this.#activation.isBroken) this.#context.abort?.((error as Error).message);
        throw error;
      }
    }

    fetch(request: Request): Promise<unknown> { return this.#send(_request(request)); }
    alarm(): Promise<unknown> { return this.#send(["alarm"]); }
    webSocketMessage(socket: object, message: unknown): Promise<unknown> { return this.#send(["message", socket, message]); }
    webSocketClose(socket: object, code: number, reason: string): Promise<unknown> { return this.#send(["close", socket, code, reason]); }
    webSocketError(socket: object, error: unknown): Promise<unknown> { return this.#send(["close", socket, 1006, _error(error)[1]]); }
  };
}

function _request(request: Request): unknown[] {
  return ["fetch", request.method, request.url, [...request.headers], request.body ? request : null];
}
