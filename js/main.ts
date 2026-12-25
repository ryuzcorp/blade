// Loads the program and hands it the messages the cell process delivers.

/// The WebAssembly module that came with the program at this place.
const { moduleAt: _moduleAt } = __ps_lib("wasm") as { moduleAt(index: number): object };

// Who this VM is, as WebSocket names begin: "<class>/<id>" or "@/<shard>".
let _self: string | null = null;
let _app: Record<string, unknown> | null = null;
let _object: DurableObject | null = null;
// While set, blockConcurrencyWhile() is running and events wait for it.
let _gate: Promise<unknown> | null = null;

/// A binding from `wrangler.json`: its `type` picks how the worker sees `value`.
interface ConfigBinding {
  type: string;
  name: string;
  value: unknown;
}
/// A queue consumer from `wrangler.json`: which queue, and how it is delivered.
interface ConsumerConfig {
  queue: string;
  max_batch_size?: number;
  max_batch_timeout?: number;
  max_retries?: number;
  retry_delay?: number;
  dead_letter_queue?: unknown;
}
interface AppConfig {
  bindings: ConfigBinding[];
  date?: string;
  flags?: string[];
  node?: { date: string; env: Record<string, string> };
}

interface NodeProcessModule {
  default: { env: Record<string, string> };
}

type ModuleFactory = ((module: { exports: unknown }, exports: unknown, require: (name: string) => unknown) => void) | number;
// The modules of Node that BLADE does not have. Packages import some that they need for a few of their functions, or on
// Node alone, so one loads: what it is asked for is there, and throws when it is used.
const _NODE_MISSING = new Set((
  "child_process cluster console dgram dns dns/promises domain fs fs/promises http http2 https inspector module path/win32 perf_hooks " +
  "readline readline/promises repl sys tty util/types v8 vm worker_threads"
).split(" "));
const _missing = (name: string) => function (): never { throw new Error(name + " is not supported by BLADE"); };
const _missingModule = (name: string): unknown => {
  const made: Record<string, unknown> = {};
  const module: unknown = new Proxy(_missing(name), {
    get(target, key, receiver) {
      if (key === "default") return module;
      if (typeof key === "symbol" || key === "then" || key === "__esModule" || key in target) return Reflect.get(target, key, receiver);
      return made[key] ??= _missing(name + "." + key);
    },
  });
  return module;
};

// `require` of a module of Node answers its default export, as Node does. Where that is a function, as for `events`, it
// gets the other exports too, so that an `import` finds the same in it as in a namespace.
const _nodeExports = (exports: Record<string, unknown>): unknown => {
  const main = exports.default;
  if (typeof main !== "function") return exports;
  for (const name of Object.keys(exports)) {
    if (!Object.hasOwn(main, name)) Object.defineProperty(main, name, { value: exports[name], writable: true, configurable: true });
  }
  return main;
};

type ModuleRequire = (name: string) => unknown;
const _require = (modules: Record<string, ModuleFactory>, node: AppConfig["node"]): ModuleRequire => {
  const loaded: Record<string, { exports: unknown }> = {
    "cloudflare:workers": { exports: _WORKERS_MODULE },
    "cloudflare:sockets": { exports: _SOCKETS_MODULE },
    "node:async_hooks": { exports: _ASYNC_HOOKS_MODULE },
  };
  const require = (given: string): unknown => {
    // `process/` is `process`, see `node_short` in pkg/cell.
    let name = given.replace(/\/$/, "");
    const known = (name: string): boolean => Object.hasOwn(loaded, name) || Object.hasOwn(modules, name);
    // A bare name reaches its `node:` module: `require("buffer")` loads "node:buffer".
    if (!known(name) && known("node:" + name)) name = "node:" + name;
    if (!Object.hasOwn(loaded, name)) {
      if (!Object.hasOwn(modules, name)) {
        const bare = name.replace(/^node:/, "");
        if (!node || !_NODE_MISSING.has(bare)) throw new Error("Module not found: " + name);
        return (loaded[name] = { exports: _missingModule("node:" + bare) }).exports;
      }
      const module = (loaded[name] = { exports: {} });
      const entry = modules[name];
      if (typeof entry === "number") {
        module.exports = { __esModule: true, default: _moduleAt(entry) };
      } else {
        entry(module, module.exports, require);
        // The `process.env` workerd populates for compatibility dates from 2025-04-01 on. Assign into
        // the object, never a new one: the named `env` import is the same reference.
        if (name === "node:process" && node !== undefined && node.date >= "2025-04-01") Object.assign((module.exports as NodeProcessModule).default.env, node.env);
        if (name.startsWith("node:")) module.exports = _nodeExports(module.exports as Record<string, unknown>) as {};
      }
    }
    return loaded[name].exports;
  };
  return require;
};

/// `import(name)`, with `require` that of the module it is in.
const _namespaces = new WeakMap<object, object>();
const _load = async (require: ModuleRequire, name: unknown): Promise<unknown> => {
  const exports = require(`${name}`) as object;
  if ((exports as { __esModule?: boolean }).__esModule) return exports;
  let namespace = _namespaces.get(exports);
  if (namespace === undefined) _namespaces.set(exports, namespace = { default: exports, ...exports });
  return namespace;
};

// Names whose values come from `load` when the program asks for the first of them. An object that uses none
// would hold a third more memory with them.
const _defineLazily = (names: string[], load: () => Record<string, unknown>): void => {
  const define = (name: string, value: unknown): void => { Object.defineProperty(_globalThis, name, { value, writable: true, enumerable: true, configurable: true }); };
  for (const name of names) {
    Object.defineProperty(_globalThis, name, {
      get(): unknown {
        const values = load();
        // The program may have set some of them itself by now.
        for (const other of names) if (Object.getOwnPropertyDescriptor(_globalThis, other)?.get) define(other, values[other]);
        return values[name];
      },
      set(value: unknown) { define(name, value); },
      enumerable: true, configurable: true,
    });
  }
};

// The globals that `nodejs_compat` adds.
const _defineNodeGlobals = (require: ModuleRequire, node: NonNullable<AppConfig["node"]>): void => {
  _defineGlobals({ global: _globalThis });
  _defineLazily(["Buffer"], () => require("node:buffer") as Record<string, unknown>);
  _defineLazily(["process"], () => ({ process: (require("node:process") as NodeProcessModule).default }));
  const timers = ["setImmediate", "clearImmediate"];
  if (node.date >= "2026-02-10") timers.push("setTimeout", "setInterval", "clearTimeout", "clearInterval");
  _defineLazily(timers, () => require("node:timers") as Record<string, unknown>);
};

const _start = (modules: Record<string, ModuleFactory>, main: string, config: AppConfig, to: string, classes: string[]): typeof _exports => {
  _localWorker = to;
  for (const flag of config.flags ?? []) _flags.add(flag);
  _compatDate = config.date ?? "";
  for (const flag of _flags) _compatibilityFlags[flag] = true;
  _compatibilityFlags.rpc_dispose_cancels_call = _rpcDisposeCancels();
  for (const { type, name, value } of config.bindings) _env[name] = _BINDINGS[type](value as never);
  const require = _require(modules, config.node);
  _defineIntl();
  if (config.node !== undefined) _defineNodeGlobals(require, config.node);
  _app = require(main) as Record<string, unknown>;
  // Including classes bound only by another Worker.
  for (const name of classes) _exportedClass(name);
  return _exports;
};

// What the cell process calls.
const _exports = {
  async deliver(head: FrameHead, payload: string): Promise<void> {
    // Every event starts with the empty context: whatever a previous event installed stays
    // with the work it queued, and handlers, alarms and sockets never inherit one.
    __ps_async_ctx_swap(undefined);
    try { _DELIVER[head.t](head, payload); } catch (e) { console.error("Uncaught", e); }
  },
};

const _BLOCK_CTX_KEY = {};
const _MAX_BLOCK_DEPTH = 64;
let _gateCount = 0;
let _gateResolve: (() => void) | null = null;
let _brokenReason: unknown = null;
let _hibWsTimeout: number | null = null;

interface BlockFrame {
  depth: number;
}
const _currentBlock = (): BlockFrame | null => {
  const ctx = __ps_async_ctx_get() as unknown[] | undefined;
  if (ctx === undefined) return null;
  for (let i = ctx.length - 2; i >= 0; i -= 2) {
    if (ctx[i] === _BLOCK_CTX_KEY) return ctx[i + 1] as BlockFrame;
  }
  return null;
};

const _enterGate = (): void => {
  if (_gateCount === 0) {
    const { promise, resolve } = Promise.withResolvers();
    _gate = promise;
    _gateResolve = resolve as () => void;
  }
  _gateCount++;
};
const _leaveGate = (): void => {
  _gateCount--;
  if (_gateCount === 0) {
    const done = _gateResolve;
    _gate = null;
    _gateResolve = null;
    done?.();
  }
};

const _stateIds = new WeakMap<DurableObjectState, DurableObjectId>();
const _stateExports = new WeakMap<DurableObjectState, Record<string, unknown>>();

const _abortObject = (reason?: unknown): never => {
  const err = reason === undefined
    ? new Error("Application called abort() to reset Durable Object.")
    : new Error(String(reason));
  _brokenReason = err;
  _broken(err);
  throw err;
};

const _runBlock = (fn: unknown): Promise<unknown> => {
  if (typeof fn !== "function") {
    return Promise.reject(new TypeError("Failed to execute 'blockConcurrencyWhile' on 'DurableObjectState': parameter 1 is not of type 'function'."));
  }
  const outer = _currentBlock();
  if (outer !== null && outer.depth >= _MAX_BLOCK_DEPTH) {
    return Promise.reject(new Error("blockConcurrencyWhile() calls are nested too deeply."));
  }
  const depth = outer === null ? 0 : outer.depth + 1;
  if (outer !== null) {
    // Nested block: hold the outer gate open and schedule the callback on a later turn so
    // the enclosing body's microtasks and returned-promise reactions run first.
    _enterGate();
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        if (_brokenReason !== null) { _leaveGate(); reject(_brokenReason); return; }
        const cur = __ps_async_ctx_get() as unknown[] | undefined;
        const prev = __ps_async_ctx_swap(cur === undefined ? [_BLOCK_CTX_KEY, { depth }] : [...cur, _BLOCK_CTX_KEY, { depth }]);
        let outcome: Promise<unknown>;
        try {
          outcome = Promise.resolve((fn as () => unknown)());
        } catch (e) {
          outcome = Promise.reject(e);
        } finally {
          __ps_async_ctx_swap(prev);
        }
        outcome.then(
          (v) => { _leaveGate(); resolve(v); },
          (e) => {
            _brokenReason = e;
            _broken(e);
            _leaveGate();
            reject(e);
          },
        );
      }, 0);
    });
  }
  return (async (): Promise<unknown> => {
    while (_gate !== null) await _gate;
    _enterGate();
    await Promise.resolve();
    const cur = __ps_async_ctx_get() as unknown[] | undefined;
    const prev = __ps_async_ctx_swap(cur === undefined ? [_BLOCK_CTX_KEY, { depth }] : [...cur, _BLOCK_CTX_KEY, { depth }]);
    let result: unknown;
    try {
      const value = await (fn as () => unknown)();
      result = value;
    } catch (e) {
      _brokenReason = e;
      _broken(e);
      throw e;
    } finally {
      __ps_async_ctx_swap(prev);
      _leaveGate();
    }
    return result;
  })();
};

class DurableObjectState {
  declare facets: Record<string, unknown>;
  declare container: undefined;
  declare storage: DurableObjectStorage;
  declare id: DurableObjectId;
  declare props: Record<string, unknown>;
  declare exports: Record<string, unknown>;
  constructor(id: DurableObjectId) {
    this.facets = {};
    this.container = undefined;
    this.storage = _storage;
    this.id = id;
    this.props = {};
    this.exports = _buildExports();
    _stateIds.set(this, id);
    _stateExports.set(this, this.exports);
  }
  waitUntil(work: unknown): void { _waitUntil(work); }
  blockConcurrencyWhile(run: unknown): Promise<unknown> { return _runBlock(run); }
  abort(reason?: unknown): never { return _abortObject(reason); }
  acceptWebSocket(socket: unknown, tags?: unknown): void { _socketContext.acceptWebSocket(socket, tags); }
  getWebSockets(tag?: unknown): WebSocket[] { return _socketContext.getWebSockets(tag); }
  getTags(socket: unknown): string[] { return _socketContext.getTags(socket); }
  setWebSocketAutoResponse(pair: unknown): void { _socketContext.setWebSocketAutoResponse(pair); }
  getWebSocketAutoResponse(): WebSocketRequestResponsePair | null { return _socketContext.getWebSocketAutoResponse(); }
  getWebSocketAutoResponseTimestamp(socket: unknown): Date | null { return _socketContext.getWebSocketAutoResponseTimestamp(socket); }
  setHibernatableWebSocketEventTimeout(timeoutMs?: unknown): void {
    _hibWsTimeout = timeoutMs === undefined ? null : Number(timeoutMs);
  }
  getHibernatableWebSocketEventTimeout(): number | null { return _hibWsTimeout; }
}
Object.defineProperty(DurableObjectState.prototype, Symbol.toStringTag, { value: "DurableObjectState", writable: true, enumerable: false, configurable: true });
for (const name of [
  "abort", "acceptWebSocket", "blockConcurrencyWhile", "getHibernatableWebSocketEventTimeout",
  "getTags", "getWebSocketAutoResponse", "getWebSocketAutoResponseTimestamp", "getWebSockets",
  "setHibernatableWebSocketEventTimeout", "setWebSocketAutoResponse", "waitUntil",
]) {
  const desc = Object.getOwnPropertyDescriptor(DurableObjectState.prototype, name);
  if (desc) Object.defineProperty(DurableObjectState.prototype, name, { ...desc, enumerable: true });
}

const _boot = async ({ cls, obj, name }: FrameHead): Promise<void> => {
  _self = (cls as string) + "/" + (obj as string);
  if ((cls as string).startsWith("@")) return;
  try {
    const ctx = new DurableObjectState(new DurableObjectId(obj as string, name as string | undefined ?? undefined));
    _object = new (_app as Record<string, ObjectClass>)[cls as string](ctx, _env);
    while (_gate !== null) await _gate;
  } catch (e) {
    _broken(e);
  }
};
// The object never became what its events expect: drop it, and let the next one start afresh.
const _broken = (e: unknown): void => {
  console.error("Uncaught in the constructor or blockConcurrencyWhile", e);
  _send({ t: "broken", message: _failure(e).message });
};

type ObjectMethod = (...args: unknown[]) => unknown;
const _objectEvent = async (method: string, ...args: unknown[]): Promise<void> => {
  while (_gate !== null) await _gate;
  try {
    if (typeof (_object as unknown as Record<string, ObjectMethod>)[method] === "function") await (_object as unknown as Record<string, ObjectMethod>)[method](...args);
  } catch (e) {
    console.error("Uncaught in " + method, e);
  }
};

const _alarm = async (): Promise<void> => {
  let error: { name: string; message: string } | null = null;
  try {
    while (_gate !== null) await _gate;
    if (typeof (_object as unknown as { alarm?: unknown }).alarm !== "function") throw new Error("The Durable Object has no alarm handler");
    await (_object as unknown as { alarm: () => unknown }).alarm();
  } catch (e) {
    console.error("Uncaught in alarm", e);
    error = _failure(e);
  }
  _send({ t: "alarm-done", ok: error === null });
};

// Those of `_object`.
let _ownRpcNames: Set<string> | null = null;
const _serve = async (head: FrameHead, payload: string): Promise<void> => {
  try {
    while (_gate !== null) await _gate;
    if (_object !== null) {
      const object = _object as unknown as Record<string, ObjectMethod>;
      if (head.kind === "http") {
        if (typeof object.fetch !== "function") throw new Error("The Durable Object has no fetch handler");
        return await _serveHttp(head, payload, (request) => object.fetch(request) as Promise<Response>);
      }
      const args = _decode(await _textOf(head, payload)) as unknown[];
      if (!(_object instanceof DurableObject)) throw new TypeError(_NO_DO_RPC);
      const names = _ownRpcNames ??= new Set(_rpcNames(_object.constructor as unknown as ObjectClass));
      if (head.kind !== "rpc" || !names.has(head.method as string)) throw new TypeError("The Durable Object has no method " + head.method);
      return _answer(head, await object[head.method as string](...args));
    }

    const name = typeof head.entrypoint === "string" ? head.entrypoint : "";
    const exported = _app?.[name || "default"];
    if (name) {
      if (exported === undefined) throw new TypeError("The worker does not export entrypoint " + name);
      if (typeof exported !== "function" || !(exported.prototype instanceof WorkerEntrypoint)) {
        throw new TypeError("Entrypoint " + name + " must extend WorkerEntrypoint");
      }
    }
    const ctx = _workerContext(typeof head.props === "string" ? _decode(head.props) : {});
    if (head.kind === "rpc") {
      const args = _decode(await _textOf(head, payload)) as unknown[];
      if (!_entrypointRpcNames(exported).includes(head.method as string)) {
        throw new TypeError(`The RPC receiver does not implement the method "${head.method as string}".`);
      }
      const instance = new (exported as new (ctx: WorkerContext, env: Env) => Record<string, ObjectMethod>)(ctx, _env);
      return _answer(head, await instance[head.method as string](...args));
    }
    const target = _workerHandlers(exported, ctx);
    const who = name ? "Entrypoint " + name : "The main module";
    if (head.kind === "http") {
      if (typeof target?.fetch !== "function") throw new Error(who + " has no fetch handler");
      return await _serveHttp(head, payload, (request) => target.fetch!(request, _env, ctx) as Promise<Response>);
    }
    const args = _decode(await _textOf(head, payload)) as unknown[];
    if (head.kind === "event") return _answer(head, await _WORKER_EVENTS[head.method as string](target, ctx, ...args));
    if (head.kind === "queue") return _answer(head, await _serviceQueue(target, ctx, ...(args as [string, QueueMessage[]])));
    if (head.kind !== "scheduled" || typeof target?.scheduled !== "function") throw new Error(who + " has no scheduled handler");
    const [cron, scheduledTime] = args;
    let noRetry = false;
    await target.scheduled({ cron, scheduledTime, type: "scheduled", noRetry() { noRetry = true; } }, _env, ctx);
    _answer(head, _hasExtraHandlers() ? { outcome: "ok", noRetry } : undefined);
  } catch (e) {
    console.error("Uncaught", e);
    _send({ t: "res", id: head.id, error: _failure(e) });
  }
};
const _answer = ({ id }: FrameHead, value: unknown): void => { _sendText({ t: "res", id }, _encode(value)); };

type DeliverHandler = (head: FrameHead, payload: string) => unknown;
const _DELIVER: Record<string, DeliverHandler> = {
  boot: _boot, req: _serve, alarm: _alarm, timer: _fireTimer, res: _answered,
  data: _received, end: _ended, starttls: ({ sid }) => _tcpHandleStartTls(sid as number), credit: _credited, cancel: _cancelled,
  "ws-open": _socketOpened, "ws-msg": _socketMessage, "ws-close": _socketClosed,
};
