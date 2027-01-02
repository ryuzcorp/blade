// Loads the program and hands it the messages the cell process delivers.

/// The WebAssembly module that came with the program at this place.
const { moduleAt: _moduleAt } = __ps_lib("wasm") as { moduleAt(index: number): object };

// Who this VM is, as WebSocket names begin: "<class>/<id>" or "@/<shard>".
let _self: string | null = null;
let _app: Record<string, unknown> | null = null;
let _object: DurableObject | null = null;

/// A binding from `wrangler.json`: its `type` picks how the worker sees `value`.
interface ConfigBinding {
  type: string;
  name: string;
  value: unknown;
}
/// A queue consumer from `wrangler.json`: which queue, and how it is delivered.
interface ConsumerConfig {
  queue: string;
  type?: "worker" | "http_pull";
  visibility_timeout_ms?: number;
  max_concurrency?: number;
  max_batch_size?: number;
  max_batch_timeout?: number;
  max_retries?: number;
  retry_delay?: number;
  dead_letter_queue?: string;
}
interface AppConfig {
  assets?: AssetOptions;
  bindings: ConfigBinding[];
  containers?: ContainerConfigEntry[];
  released?: string[];
  date?: string;
  flags?: string[];
  compatibility?: Record<string, boolean>;
  capabilities?: { name: string; stub: Binding }[];
  resources?: { name: string; binding: ConfigBinding }[];
  outbound?: Binding | null;
  modern?: boolean;
  legacyNode?: boolean;
  als?: boolean;
  node?: { noBundle?: boolean; date: string; env: Record<string, string> };
}

class WorkerGlobalScope extends EventTarget {
  constructor() { super(); throw new TypeError("Illegal constructor"); }
}
class ServiceWorkerGlobalScope extends WorkerGlobalScope {}
class PromiseRejectionEvent extends Event {
  constructor() { super("unhandledrejection"); throw new TypeError("Illegal constructor"); }
}
class ScheduledEvent extends ExtendableEvent {
  noRetry(): void { throw new TypeError("Illegal invocation"); }
}
class TailEvent extends ExtendableEvent {}

class Navigator {
  constructor() { throw new TypeError("Illegal constructor"); }
  sendBeacon(...[url, body]: [string, unknown?]): boolean {
    if (!arguments.length) throw new TypeError("Failed to execute 'sendBeacon' on 'Navigator': parameter 1 is not of type 'string'.");
    _waitUntil(fetch(url, { method: "POST", body }));
    return true;
  }
}
const _installNavigator = (language: boolean): void => {
  const navigator = Object.create(Navigator.prototype);
  const fields = language ? ["languages", "language", "platform", "hardwareConcurrency", "userAgent"]
    : ["platform", "hardwareConcurrency", "userAgent"];
  for (const key of fields) {
    Object.defineProperty(navigator, key, { value: Reflect.get(_navigator, key), enumerable: true, configurable: true });
  }
  Object.defineProperty(Navigator.prototype, "sendBeacon", { enumerable: true });
  _setTag(Navigator.prototype, "Navigator");
  _defineGlobals({ Navigator, navigator });
};

// Workerd's Buffers have no pool. Its inspect method is also usable as
// a formatter on other receivers, which need not have native Buffer slots.
interface NodeBufferModule {
  Buffer: { prototype: { inspect(depth?: number, options?: unknown): string }; isBuffer(value: unknown): boolean };
}
const _nodeBuffer = ({ Buffer }: NodeBufferModule): void => {
  Object.defineProperty(Buffer, "poolSize", { writable: false, configurable: false });
  for (const name of ["offset", "parent"]) {
    const getter = Object.getOwnPropertyDescriptor(Buffer.prototype, name)?.get;
    if (getter) Object.defineProperty(getter, "name", { value: "get" });
  }
  const format = Buffer.prototype.inspect;
  Buffer.prototype.inspect = function inspect(depth, options) {
    if (Buffer.isBuffer(this)) return format.call(this, depth, options);
    const text = (this as unknown as { toString(encoding: string): string }).toString("hex");
    return "<Buffer " + (text.match(/.{1,2}/g) ?? []).join(" ") + ">";
  };
};

interface NodeProcessModule extends Record<string, unknown> {
  default: { env: Record<string, string>; versions: Record<string, string> };
}
interface NodeTimersModule {
  clearTimeout(timer: unknown): void;
  clearInterval(timer: unknown): void;
}

// The modules of Node that BLADE does not have. Packages import some that they need for a few of their functions, or on
// Node alone, so one loads: what it is asked for is there, and throws when it is used.
const _NODE_MISSING = new Set((
  "child_process cluster console dgram dns dns/promises domain http2 inspector module path/win32 perf_hooks " +
  "readline readline/promises repl sys tty util/types v8 vm worker_threads"
).split(" "));
const _missing = (name: string) => function (): never { throw new Error(name + " is not supported by BLADE"); };
const _missingModule = (name: string): Namespace => {
  const made: Record<string, unknown> = {};
  const module: Namespace = new Proxy(made, {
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
const _nodeExports = (exports: Namespace): void => {
  const main = exports.default;
  if (typeof main !== "function") return;
  for (const name of Object.keys(exports)) {
    if (!Object.hasOwn(main, name)) Object.defineProperty(main, name, { value: exports[name], writable: true, configurable: true });
  }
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
const _defineNodeGlobals = (require: ModuleRequire, node: boolean, modernTimers: boolean): void => {
  if (node) {
    _defineGlobals({ global: _globalThis });
    _defineLazily(["Buffer"], () => require("node:buffer") as Record<string, unknown>);
    _defineLazily(["process"], () => ({ process: (require("node:process") as NodeProcessModule).default }));
    _defineLazily(["setImmediate", "clearImmediate"], () => require("node:timers") as Record<string, unknown>);
  }
  // The timers flag is independent of node:compat. Modern timers are Timeout
  // objects; without them the VM's numeric timers stay, as on workerd.
  if (modernTimers) {
    _defineLazily(["setTimeout", "setInterval", "clearTimeout", "clearInterval"],
      () => require("node:timers") as Record<string, unknown>);
  }
};

const _start = (modules: ModuleTable, main: string, config: AppConfig, to: string, classes: string[], subrequests: number, rules: AssetRules | null, workflows: WorkflowDefinition[], tracing: boolean, aiRest: boolean, emailWebhook = false, version = "", timestamp = 0): typeof _exports | Promise<typeof _exports> => {
  if (tracing) __ps_lib("base/trace", undefined, _observe);
  _localWorker = to;
  _subrequestLimit = subrequests;
  _BINDINGS.version = (tag: string) => _versionMetadata(version, tag, timestamp);
  _BINDINGS.email = (options: MailOptions) => _sendEmail(options, emailWebhook);
  _BINDINGS.ai = (target: string) => new Ai(target, aiRest);
  for (const flag of config.flags ?? []) _flags.add(flag);
  _compatDate = config.date ?? "";
  for (const name of classes) _objectClasses.add(name);
  _containerConfigs.clear();
  for (const c of config.containers ?? []) _containerConfigs.set(c.class_name, c);
  Object.assign(_compatibilityFlags, config.compatibility);
  // Undated, unflagged apps keep their compact config and their boolean globals.
  for (const name of ["enable_nodejs_global_timers", "enable_nodejs_perf_hooks_module", "enable_global_performance_classes",
    "rpc_dispose_cancels_call", "wasm_source_url_support", "nodejs_process_version_24",
    "web_socket_auto_reply_to_close", "global_navigator", "enable_navigator_language",
    "writable_stream_spec_compliant_writer", "encoder_stream_spec_compliant_backpressure", "pipe_to_backward_propagation"]) {
    _compatibilityFlags[name] ??= false;
  }
  _compatibilityFlags.new_module_registry = !!config.modern;
  Object.assign(_Cloudflare.compatibilityFlags, _compatibilityFlags);
  if (_compatibilityFlags.enable_global_performance_classes || _compatibilityFlags.enable_nodejs_perf_hooks_module) {
    _defineGlobals({ performance: _performance, Performance, PerformanceEntry, PerformanceMeasure, PerformanceMark,
      PerformanceResourceTiming, PerformanceObserver, PerformanceObserverEntryList });
  }
  const globalNavigator = _compatibilityFlags.global_navigator;
  const language = _compatibilityFlags.enable_navigator_language;
  if (globalNavigator || (!_compatDate && !_flags.has("no_global_navigator"))) {
    _installNavigator(language || (!_compatDate && !_flags.has("disable_navigator_language")));
  } else {
    // Bless also stores built-ins in slots for bare names. Clear the slots
    // before removing the corresponding properties from the global object.
    for (const name of ["navigator", "Navigator"]) {
      _globalThis[name] = undefined;
      delete _globalThis[name];
    }
  }
  const writer = !!_compatibilityFlags.writable_stream_spec_compliant_writer;
  _configureStreams(
    writer,
    !!_compatibilityFlags.encoder_stream_spec_compliant_backpressure,
    !!_compatibilityFlags.pipe_to_backward_propagation,
    writer || !_compatDate, // Undated apps have always allowed each tee branch to cancel independently.
  );
  const bind = (name: string, value: unknown) => Object.defineProperty(_env, name, { value, writable: true, enumerable: true, configurable: true });
  for (const binding of config.bindings) {
    const { type, name, value } = binding;
    const instance = _BINDINGS[type](value as never);
    if (instance && typeof instance === "object" && ["kv", "d1", "r2", "queue", "object"].includes(type)) {
      _configured.set(instance, binding);
    }
    bind(name, instance);
  }
  for (const { name, binding } of config.resources ?? []) {
    if (binding.type === "object" && binding.value && typeof binding.value === "object" &&
        "class_name" in binding.value && typeof binding.value.class_name === "string") {
      bind(name, new DurableObjectNamespace(binding.value.class_name));
    } else bind(name, _BINDINGS[binding.type](binding.value as never));
  }
  for (const { name, stub } of config.capabilities ?? []) bind(name, _rpcRead(stub));
  if (config.outbound !== undefined) {
    const target = config.outbound && _rpcRead(config.outbound);
    _outbound = target && typeof target === "object" && "fetch" in target && typeof target.fetch === "function" ? target : null;
  }
  if (config.assets && rules) {
    _assets = _configureAssets(config.assets, rules);
    if (_assets.binding) Object.defineProperty(_env, _assets.binding, { value: _assetBinding(_assets), enumerable: true, writable: true, configurable: true });
  }
  // Undated apps have always received the same object they import as env.
  // Choose it once at startup, never by swapping the argument between calls.
  if (!_compatDate) _env = _importedEnv;
  const registry = _moduleRegistry(modules, main, config);
  _defineIntl();
  _defineNodeGlobals(registry.node, !!config.node && (_ownApp() || !config.legacyNode), !!_compatibilityFlags.enable_nodejs_global_timers);
  const root = main ? registry.main() : null;
  _app = root?.namespace ?? {};
  const ready = (): typeof _exports => {
    _fsHost?.current().release();
    // Including classes bound only by another Worker.
    for (const flow of workflows) {
      _workflowClass(flow);
      _workflows.set(flow.actor, flow);
    }
    for (const name of config.released ?? []) {
      if (_app && Object.hasOwn(_app, name)) throw new Error("The source Worker still exports the transferred class " + name);
    }
    for (const name of classes) if (!_workflows.has(name)) _exportedClass(name);
    return _exports;
  };
  return root?.pending ? root.pending.then(ready) : ready();
};

const _handle = (event: EventState, head: FrameHead, payload: string, traced: boolean): unknown => {
  if (!_HANDLED.has(head.t)) return _DELIVER[head.t](head, payload);
  return event.handler = head.t !== "req" ? _DELIVER[head.t](head, payload)
    : traced || head.kind === "event" ? _request(event, head, payload, traced) : _serve(head, payload);
};

// Delivery must finish this turn so that the cell can send any I/O the handler awaits. The
// directory stays until the handler settles.
const _withFiles = (event: EventState, run: () => unknown): void => {
  const files = event.files = new FsScope();
  try { _holdFiles(Promise.resolve(run())).catch((e) => console.error("Uncaught", e)); } finally { files.release(); }
};

// The events a handler of the app may run for.
const _HANDLED = new Set<unknown>(["req", "boot", "alarm", "ws-open", "ws-msg", "ws-close"]);

// What the cell process calls.
const _exports = {
  async deliver(head: FrameHead, payload: string, traced = false, otel?: OtelContext): Promise<void> {
    _turn++;
    // A fresh root for each event. Resumed promises and timers restore their own context, and share
    // its state across awaits even when several requests overlap in this VM.
    const event: EventState = { remaining: _subrequestLimit, since: head.since, otel };
    __ps_async_ctx_swap([_EVENT, event]);
    try {
      if (_fsHost && _HANDLED.has(head.t)) _withFiles(event, () => _handle(event, head, payload, traced));
      else _handle(event, head, payload, traced);
    } catch (e) { console.error("Uncaught", e); }
  },
};

const _MAX_BLOCK_DEPTH = 64;
interface BlockFrame {
  depth: number;
  parent?: BlockFrame;
  done?: boolean;
  children?: Promise<void>;
}

// The root and each of its facets have their own input gate. Siblings wait on
// their parent's queue. A descendant can run while its parent awaits it.
class ObjectGate {
  #count = 0;
  #open: (() => void) | undefined;
  #fail: (reason: unknown) => void;
  #parent: ObjectGate | undefined;
  blocked: Promise<void> | null = null;
  failure: { reason: unknown } | null = null;
  constructor(fail: (reason: unknown) => void, parent?: ObjectGate) { this.#fail = fail; this.#parent = parent; }
  break(reason: unknown): void {
    if (this.failure) return;
    this.failure = { reason };
    this.#fail(reason);
  }
  check(): void {
    this.#parent?.check();
    if (this.failure) throw this.failure.reason;
  }
  owner(): BlockFrame | undefined {
    const ctx = __ps_async_ctx_get() as AsyncContext;
    if (ctx) {
      for (let i = ctx.length - 2; i >= 0; i -= 2) {
        if (ctx[i] === this) return ctx[i + 1] as BlockFrame;
      }
    }
  }
  // Look when the task is ready. A section may have opened since it was armed.
  hold(owner?: BlockFrame): Promise<void> | null {
    while (owner?.done && !owner.children) owner = owner.parent;
    return owner ? owner.children ?? null : this.blocked;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (typeof fn !== "function") {
      throw new TypeError("Failed to execute 'blockConcurrencyWhile' on 'DurableObjectState': parameter 1 is not of type 'function'.");
    }
    const ctx = __ps_async_ctx_get() as AsyncContext;
    let outer = this.owner();
    while (outer?.done) outer = outer.parent;
    if (outer && outer.depth >= _MAX_BLOCK_DEPTH) throw new Error("blockConcurrencyWhile() calls are nested too deeply.");
    const frame: BlockFrame = { depth: outer ? outer.depth + 1 : 0, parent: outer };
    const previous = outer?.children;
    const turn = Promise.withResolvers<void>();
    if (outer) {
      outer.children = turn.promise;
    } else {
      while (this.blocked) await this.blocked;
    }
    if (!this.#count++) this.blocked = new Promise<void>((done) => { this.#open = done; });
    try {
      if (outer) {
        if (previous) await previous;
        this.check();
        // The child's first turn belongs to the child, just like its own timers.
        const prev = __ps_async_ctx_swap([...(ctx ?? []), this, frame]);
        let start: Promise<void>;
        try { start = scheduler.wait(0); } finally { __ps_async_ctx_swap(prev); }
        await start;
      } else {
        await Promise.resolve();
      }
      this.check();
      const prev = __ps_async_ctx_swap(ctx ? [...ctx, this, frame] : [this, frame]);
      let value: Promise<T>;
      try { value = fn(); } finally { __ps_async_ctx_swap(prev); }
      const result = await value;
      if (outer && frame.children) await frame.children;
      this.check();
      return result;
    } catch (e) {
      this.break(e);
      // The host rejects the callers. No guest catch can resume a dead event.
      if (this === _rootGate) return new Promise<T>(() => {});
      throw e;
    } finally {
      frame.done = true;
      if (outer?.children === turn.promise) outer.children = undefined;
      turn.resolve();
      if (!--this.#count && !this.failure) {
        this.blocked = null;
        this.#open?.();
        this.#open = undefined;
      }
    }
  }
}
let _rootGate = new ObjectGate((reason) => _broken(reason));

// Bless keeps the callback and its context. Delay delivery itself so an interval
// re-arms only once, when its callback actually runs.
const _timerOwners = new Map<number, BlockFrame | undefined>();
_timerHost.timer = (id, delay) => {
  __bless_timer(id, delay);
  if (delay === null) _timerOwners.delete(id);
  else if (_self && !_self.startsWith("@")) _timerOwners.set(id, _rootGate.owner());
};
const _timer = async (head: FrameHead): Promise<void> => {
  const id = head.id as number;
  const owner = _timerOwners.get(id);
  const gate = _rootGate;
  for (let wait; (wait = gate.hold(owner));) await wait;
  if (gate.failure) return;
  _timerOwners.delete(id);
  try { _fireTimer(head); } catch (e) { console.error("Uncaught", e); }
  // Bless schedules an interval again before entering its callback's context.
  if (_timerOwners.has(id)) _timerOwners.set(id, owner);
};

// Let the transport receive the body and register its streams right away.
// Only the continuation in the calling section has to wait.
const _afterInput = <T>(work: Promise<T>): Promise<T> =>
  _self && !_self.startsWith("@") ? _resumeInput(work) : work;
const _resumeInput = async <T>(work: Promise<T>): Promise<T> => {
  const gate = _rootGate;
  const owner = gate.owner();
  try { return await work; }
  finally {
    for (let wait; (wait = gate.hold(owner));) await wait;
    gate.check();
  }
};

let _hibWsTimeout: number | null = null;
class DurableObjectState<Id extends DurableObjectId | string = DurableObjectId> {
  #gate: ObjectGate;
  declare facets: DurableObjectFacets;
  declare container: DurableObjectContainer | undefined;
  declare storage: DurableObjectStorage;
  declare id: Id;
  declare props: Record<string, unknown>;
  declare exports: Record<string, unknown>;
  constructor(id: Id, gate = _rootGate, path = "", route: FacetRoute[] = [], startup?: () => string, container?: DurableObjectContainer) {
    this.#gate = gate;
    this.facets = new DurableObjectFacets(id, path, gate, route);
    this.container = container;
    this.storage = _makeStorage(path ? () => { gate.check(); return path; } : undefined, startup);
    this.id = id;
    this.props = {};
    this.exports = _buildExports();
  }
  waitUntil(work: unknown): void { _waitUntil(work); }
  blockConcurrencyWhile<T>(run: () => Promise<T>): Promise<T> { return this.#gate.run(run); }
  abort(reason?: unknown): never {
    const err = new Error(reason === undefined ? "Application called abort() to reset Durable Object." : String(reason));
    if (this.#gate === _rootGate && !this.#gate.blocked) _send({ t: "abort", ..._failure(err) });
    else this.#gate.break(err);
    throw err;
  }
  acceptWebSocket(socket: unknown, tags?: unknown): void { _socketContext.acceptWebSocket(socket, tags); }
  getWebSockets(tag?: unknown): WebSocket[] { return _socketContext.getWebSockets(tag); }
  getTags(socket: unknown): string[] { return _socketContext.getTags(socket); }
  setWebSocketAutoResponse(pair: unknown): void { _socketContext.setWebSocketAutoResponse(pair); }
  getWebSocketAutoResponse(): WebSocketRequestResponsePair | null { return _socketContext.getWebSocketAutoResponse(); }
  getWebSocketAutoResponseTimestamp(socket: unknown): Date | null { return _socketContext.getWebSocketAutoResponseTimestamp(socket); }
  setHibernatableWebSocketEventTimeout(timeoutMs?: unknown): void {
    const timeout = timeoutMs == null ? 0 : _unsigned(timeoutMs);
    if (timeout > 604800000) throw new Error("Event timeout should not exceed 604800000 ms.");
    _hibWsTimeout = timeout || null;
  }
  getHibernatableWebSocketEventTimeout(): number | null { return _hibWsTimeout; }
}
_bindingClass(DurableObjectState);
_illegalConstructor(DurableObjectState);

const _boot = async ({ cls, obj, name }: FrameHead): Promise<void> => {
  _self = (cls as string) + "/" + (obj as string);
  if ((cls as string).startsWith("@")) return;
  try {
    if (_rootGate.failure) {
      for (const id of _timerOwners.keys()) clearTimeout(id);
      _timerOwners.clear();
      _liveCursors.clear();
      _rootGate = new ObjectGate((reason) => _broken(reason));
      _hibWsTimeout = null;
      _object = null;
    }
    const objId = new DurableObjectId(obj as string, name as string | undefined ?? undefined);
    const ccfg = typeof cls === "string" ? _containerConfigs.get(cls) : undefined;
    const container = ccfg && typeof cls === "string" ? new DurableObjectContainer(cls, obj as string, ccfg) : undefined;
    const ctx = new DurableObjectState(objId, _rootGate, "", [], undefined, container);
    const flow = typeof cls === "string" && _workflows.get(cls);
    _object = flow ? new WorkflowActor(ctx, flow) : new (_app as Record<string, ObjectClass>)[cls as string](ctx, _env);
    while (_rootGate.blocked) await _rootGate.blocked;
  } catch (e) {
    _broken(e);
  }
};
// The object never became what its events expect: drop it, and let the next one start afresh.
const _broken = (e: unknown): void => {
  console.error("Uncaught in the constructor or blockConcurrencyWhile", e);
  _send({ t: "broken", ..._failure(e) });
};

type ObjectMethod = (...args: unknown[]) => unknown;
const _objectEvent = async (method: string, ...args: unknown[]): Promise<void> => {
  while (_rootGate.blocked) await _rootGate.blocked;
  try {
    if (typeof (_object as unknown as Record<string, ObjectMethod>)[method] === "function") await (_object as unknown as Record<string, ObjectMethod>)[method](...args);
  } catch (e) {
    console.error("Uncaught in " + method, e);
  }
};

const _alarm = async (head: FrameHead): Promise<void> => {
  let error: { name: string; message: string } | null = null;
  try {
    while (_rootGate.blocked) await _rootGate.blocked;
    if (_object && typeof head.facet === "string" && typeof head.startup === "string") {
      await _object.ctx.facets[_deliverFacetAlarm](head.facet, JSON.parse(head.startup));
    } else {
      if (!_object || !("alarm" in _object) || typeof _object.alarm !== "function") throw new Error("The Durable Object has no alarm handler");
      await _object.alarm();
    }
  } catch (e) {
    console.error("Uncaught in alarm", e);
    error = _failure(e);
  }
  _send({ t: "alarm-done", ok: error === null });
};

const _serve = async (head: FrameHead, payload: string): Promise<void> => {
  // A release can follow the request before even its last argument has arrived.
  const owner = head.kind === "cap-rpc" && typeof head.cap === "number" ? _capExports.get(head.cap) : undefined;
  if (owner) owner.refs++;
  const email = head.kind === "email" ? _event() : undefined;
  let rpc: RpcValue | undefined;
  let socket: Socket | undefined;
  try {
    if (head.kind === "connect") socket = _incomingSocket(head);
    if (head.kind === "rpc" || head.kind === "cap-rpc" || head.kind === "email") {
      const read = _rpcDecode(head, payload);
      rpc = read instanceof Promise ? await read : read;
    }
    while (_rootGate.blocked) await _rootGate.blocked;
    const args = rpc?.value;
    if (rpc && !Array.isArray(args)) throw new TypeError("Invalid RPC arguments");
    if (head.kind === "cap-rpc") {
      if (!owner || !Array.isArray(args)) throw new Error("The RPC target is gone");
      const method = _simpleRpc(owner.value, head);
      if (method) return _rpcEncode({ t: "res", id: head.id }, await Reflect.apply(method, owner.value, args));
      return await _serveRpc(owner.value, head, args);
    }
    if (_object !== null) {
      const object = _object as unknown as Record<string, ObjectMethod>;
      if (socket) {
        if (typeof object.connect !== "function") throw new Error(_CONNECT_REFUSED);
        return await _serveSocket(head, socket, (s) => object.connect(s));
      }
      if (head.kind === "container-intercept") {
        const cls = typeof head.cls === "string" ? head.cls : "";
        const obj = typeof head.obj === "string" ? head.obj : "";
        const dispatch = (globalThis as Record<string, unknown>).__bladeDispatchContainerIntercept as
          | ((c: string, o: string, r: Request) => Promise<Response | null>)
          | undefined;
        return await _serveHttp(head, payload, async (request) => {
          const res = dispatch ? await dispatch(cls, obj, request) : null;
          return res ?? new Response("Container intercept handler not registered.", { status: 403 });
        });
      }
      if (head.kind === "http") {
        if (typeof object.fetch !== "function") throw new Error("The Durable Object has no fetch handler");
        return await _serveHttp(head, payload, (request) => object.fetch(request) as Promise<Response>);
      }
      if (!(_object instanceof DurableObject)) throw new TypeError(_NO_DO_RPC);
      if (!Array.isArray(args)) throw new TypeError("Invalid RPC arguments");
      const method = _simpleRpc(_object, head);
      if (method) return _rpcEncode({ t: "res", id: head.id }, await Reflect.apply(method, _object, args));
      return await _serveRpc(_object, head, args);
    }

    if (head.facet && _localWorker.startsWith("dynamic:")) {
      const actor = _loadedActor(head);
      if (head.kind === "http") return await _serveHttp(head, payload, request => actor.call(() => actor.fetch(request)));
      if (!Array.isArray(args)) throw new TypeError("Invalid facet RPC");
      return _rpcEncode({ t: "res", id: head.id }, await actor.call(() => actor.rpc(String(head.method), args)));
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
    if (head.kind === "email" && Array.isArray(args)) {
      await _receiveEmail(_workerHandlers(exported, ctx), ctx, args);
      return _rpcEncode({ t: "res", id: head.id }, undefined);
    }
    if (Array.isArray(args)) {
      if (typeof exported !== "function" || !(exported.prototype instanceof WorkerEntrypoint)) {
        throw new TypeError(`The RPC receiver does not implement the method "${head.method as string}".`);
      }
      const instance = new (exported as new (ctx: WorkerContext, env: Env) => WorkerEntrypoint)(ctx, _env);
      const method = _simpleRpc(instance, head);
      if (method) return _rpcEncode({ t: "res", id: head.id }, await Reflect.apply(method, instance, args));
      return await _serveRpc(instance, head, args);
    }
    const who = name ? "Entrypoint " + name : "The main module";
    if (head.kind === "http") {
      return await _serveHttp(head, payload, (request) => {
        if (!name && _assets) {
          const answer = _routeAsset(_assets, request, exported !== undefined || _hasFetchListener);
          if (answer) return answer;
        }
        if (!name && exported === undefined && _hasFetchListener) return _serviceWorkerFetch(request);
        const target = _workerHandlers(exported, ctx);
        if (typeof target?.fetch !== "function") throw new Error(who + " has no fetch handler");
        return target.fetch(request, _env, ctx) as Promise<Response>;
      });
    }
    const target = _workerHandlers(exported, ctx);
    if (socket) {
      if (typeof target?.connect !== "function") throw new Error(_CONNECT_REFUSED);
      return await _serveSocket(head, socket, (s) => target.connect!(s, _env, ctx));
    }
    const eventArgs = _decode(await _textOf(head, payload)) as unknown[];
    if (_invocation()) {
      const [name, detail] = eventArgs;
      if (head.method === "scheduled") _record("event", { cron: name, scheduledTime: detail });
      if (head.method === "queue" && Array.isArray(detail)) _record("event", { queue: name, batchSize: detail.length });
    }
    if (head.kind === "event") return _answer(head, await _WORKER_EVENTS[head.method as string](target, ctx, ...eventArgs));
    if (head.kind === "queue") return _answer(head, await _serviceQueue(target, ctx, who, ...(eventArgs as [string, QueueMessage[]])));
    if (head.kind !== "scheduled" || typeof target?.scheduled !== "function") throw new Error(who + " has no scheduled handler");
    const [cron, scheduledTime] = eventArgs;
    let noRetry = false;
    await target.scheduled({ cron, scheduledTime, type: "scheduled", noRetry() { noRetry = true; } }, _env, ctx);
    _answer(head, _hasExtraHandlers() ? { outcome: "ok", noRetry } : undefined);
  } catch (e) {
    if (socket) {
      // No response stream has been advertised, so only cancel the request stream.
      socket._state.txEnded = true;
      await socket.close();
    } else _uncaught("Uncaught", e);
    _send({ t: "res", id: head.id, error: _handlerFailure(e) });
  } finally {
    // The response is already on its way. Background replies can register more work as they settle.
    for (const work of email?.waiting ?? []) await work;
    rpc?.dispose();
    if (owner) _dropRef(owner);
  }
};
const _answer = ({ id }: FrameHead, value: unknown): void => { _sendText({ t: "res", id }, _encode(value)); };

type DeliverHandler = (head: FrameHead, payload: string) => unknown;
const _DELIVER: Record<string, DeliverHandler> = {
  "cap-release": _releaseCap, "cap-end": ({ cap }) => { if (typeof cap === "number") _capImports.delete(cap); },
  boot: _boot, alarm: _alarm, timer: _timer, res: _answered,
  data: _received, end: _ended, starttls: ({ sid }) => _tcpHandleStartTls(sid as number), credit: _credited, cancel: _cancelled,
  "ws-open": _socketOpened, "ws-msg": _socketMessage, "ws-close": _socketClosed,
};
