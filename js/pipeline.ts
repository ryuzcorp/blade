// A property is a path, not a request. A call (or awaiting a property) fixes its arguments
// and schedules a send. Until the microtask runs, dependent calls can join the same request.
interface RpcEndpoint {
  head: FrameHead | (() => Promise<FrameHead>);
  hold?: () => RemoteHandle;
}
interface RpcPromise extends Promise<unknown>, Disposable {
  (...args: unknown[]): RpcPromise;
  dup(): RpcPromise;
}
// Each step starts on the receiver (-1) or an earlier step. References replace argument
// slots with earlier results. An empty path duplicates the result of a previous step.
type RpcOp = { op: "get"; key: string } | { op: "call"; method: string | null; args: unknown[] };
interface RpcStep {
  on: number;
  ops: RpcOp[];
  refs: [number, number][];
  intermediate: boolean;
}
type RpcReply = { value: unknown; deferred?: boolean } | { error: ReturnType<typeof _failure> };
const _sameEndpoint = (a: RpcEndpoint, b: RpcEndpoint): boolean =>
  a === b || (typeof a.head !== "function" && typeof b.head !== "function" && JSON.stringify(a.head) === JSON.stringify(b.head));

// What stands behind a promise or a property is the handler of its proxy, so that a call costs no
// closures: the call itself behind the promise of its answer, and a path behind a property.
const _callable = (): void => {};
const _rpcProxyOf = (handler: RpcPath | RpcPending): RpcPromise => new Proxy(_callable, handler) as unknown as RpcPromise;
// Which handler a function has, if it is such a proxy: the trap answers for it.
let _askedHandler: RpcPath | RpcPending | undefined;
const _rpcHandlerOf = (value: object): RpcPath | RpcPending | undefined => {
  _askedHandler = undefined;
  Object.getPrototypeOf(value);
  return _askedHandler;
};
const _rpcGet = (handler: RpcPath | RpcPending, tag: string, name: string | symbol): unknown => {
  if (name === "then" || name === "catch" || name === "finally") {
    const promise = _afterInput(handler.evaluate().read(true));
    return promise[name].bind(promise);
  }
  if (name === Symbol.dispose) return () => handler.dispose();
  if (name === Symbol.toStringTag) return tag;
  if (typeof name !== "string" || name === "toJSON") return undefined;
  if (name === "toString") return () => "[object " + tag + "]";
  if (name === "dup") return () => {
    const call = handler.evaluate();
    return _rpcProxyOf(new RpcPending(new RpcPath(call.path.endpoint, [], call)));
  };
  return _rpcProxyOf(handler.member(name));
};

// The traps that both handlers have. All proxies have the one target, so nothing may change it. Both are
// plain classes that assign in the constructor: a base class or field declarations would double their cost.
const _RPC_TRAPS = {
  getPrototypeOf(this: RpcPath | RpcPending): object {
    _askedHandler = this;
    return Function.prototype;
  },
  setPrototypeOf: () => false,
  defineProperty: () => false,
  deleteProperty: () => false,
  preventExtensions: () => false,
};
class RpcPath {
  declare endpoint: RpcEndpoint;
  declare keys: string[];
  /// The call whose answer the path starts from, if not at the endpoint itself.
  declare parent: RpcPending | undefined;
  declare canceled: boolean;
  /// The last read of the property.
  declare value?: RpcPending;
  constructor(endpoint: RpcEndpoint, keys: string[], parent?: RpcPending, canceled = false) {
    this.endpoint = endpoint;
    this.keys = keys;
    this.parent = parent;
    this.canceled = canceled;
  }
  evaluate(): RpcPending { return this.value = new RpcPending(this); }
  member(name: string): RpcPath { return new RpcPath(this.endpoint, [...this.keys, name], this.parent, this.canceled); }
  dispose(): void {
    if (_rpcDisposeCancels()) this.canceled = true;
    this.value?.dispose();
  }
  get(_: unknown, name: string | symbol): unknown { return _rpcGet(this, "JsRpcProperty", name); }
  apply(_: unknown, __: unknown, args: unknown[]): RpcPromise { return _rpcProxyOf(new RpcPending(this, args)); }
}
const _rpcProperty = (endpoint: RpcEndpoint, name: string): RpcPromise => _rpcProxyOf(new RpcPath(endpoint, [name]));
const _rpcPromise = (endpoint: RpcEndpoint, args: unknown[]): RpcPromise => _rpcProxyOf(new RpcPending(new RpcPath(endpoint, []), args));

// A later call can join several previously independent groups. Preserve the order
// in which the user invoked their methods, regardless of the order of its arguments.
let _rpcOrder = 0;
class RpcPending {
  declare order: number;
  declare path: RpcPath;
  declare args: unknown[] | undefined;
  /// The calls that leave together with this one, until they have.
  declare batch: RpcPending[] | null;
  declare state: "waiting" | "deferred" | "answered" | "failed";
  declare disposed: boolean;
  /// Whether the program has the promise of the answer, and so has to dispose of it.
  declare observed: boolean;
  /// The answer or, if it has failed, the error.
  declare result: unknown;
  /// Made when somebody asks. The error of an answer that nobody asks for travels down the chain.
  declare answer: PromiseWithResolvers<unknown> | undefined;
  /// The event that made the call.
  declare event: EventState | undefined;
  // Most calls have neither, and an object with few fields is cheap.
  /// The calls whose answers are arguments of this one, by position.
  declare inputs?: Map<number, RpcPending>;
  declare held?: RemoteHandle;
  constructor(path: RpcPath, args?: unknown[]) {
    this.order = 0;
    this.args = args;
    this.batch = null;
    this.state = "waiting";
    this.disposed = this.observed = false;
    this.result = this.answer = undefined;
    this.event = _event();
    const previous = path.parent;
    if (previous?.state === "answered" && !previous.disposed && path.keys.length) {
      const endpoint = _rpcDestination(previous.result);
      if (endpoint) path = new RpcPath(endpoint, path.keys, undefined, path.canceled);
    }
    this.path = path;
    try {
      if (path.canceled) throw new DOMException(_rpcCanceled, "AbortError");
      if (path.parent?.disposed) throw new Error("RPC promise used after being disposed.");
      if (!path.parent && path.endpoint.hold) this.held = path.endpoint.hold();
      let batch = path.parent?.batch;
      for (let i = 0; args && i < args.length; i++) {
        const value = args[i];
        const input = typeof value === "function" && _rpcHandlerOf(value);
        if (!input) continue;
        const source = input.evaluate();
        (this.inputs ??= new Map()).set(i, source);
        if (!source.batch || path.parent?.batch === null || source.path.parent?.batch === null || !_sameEndpoint(path.endpoint, source.path.endpoint)) continue;
        if (batch && source.batch !== batch) {
          for (const other of batch) {
            source.batch.push(other);
            other.batch = source.batch;
          }
        }
        batch = source.batch;
      }
      this.order = ++_rpcOrder;
      if (batch) batch.push(this);
      else queueMicrotask(() => { if (this.batch) _dispatchRpc(this.batch); });
      this.batch = batch ?? [this];
    } catch (e) {
      this.fail(e);
    }
  }
  // As the handler of its promise.
  evaluate(): RpcPending { return this; }
  member(name: string): RpcPath { return new RpcPath(this.path.endpoint, [name], this); }
  get(_: unknown, name: string | symbol): unknown { return _rpcGet(this, "JsRpcPromise", name); }
  apply(_: unknown, __: unknown, args: unknown[]): RpcPromise {
    return _rpcProxyOf(new RpcPending(new RpcPath(this.path.endpoint, [], this), args));
  }
  // As a call on the link.
  get target(): object | undefined {
    const { head } = this.path.endpoint;
    return typeof head === "function" ? undefined : _addressed(head.to);
  }
  get rpc(): boolean { return true; }
  resolve({ head, payload }: FrameAnswer): void {
    this.held?.[Symbol.dispose]();
    try {
      const answer = _rpcDecode(head, payload);
      if (answer instanceof Promise) answer.then((value) => this.finish(_rpcResult(value)), (error) => this.fail(error));
      else this.finish(_rpcResult(answer));
    } catch (e) { this.fail(e); }
  }
  reject(error: unknown): void {
    this.held?.[Symbol.dispose]();
    this.fail(error);
  }

  read(claim = false): Promise<unknown> {
    this.observed ||= claim;
    const answer = this.answer ??= Promise.withResolvers();
    if (this.state === "deferred") {
      this.state = "waiting";
      const load = this.result as RemoteHandle;
      load().then((value) => this.finish(value), (error) => this.fail(error)).finally(() => load[Symbol.dispose]());
    } else if (this.state === "answered") answer.resolve(this.result);
    else if (this.state === "failed") answer.reject(this.result);
    return answer.promise;
  }
  finish(value: unknown, deferred = false): void {
    if (this.settled) return _disposeResult(value);
    this.result = value;
    if (!this.observed && value !== null && (typeof value === "function" || typeof value === "object")) _keepRpcResult(this);
    this.state = deferred ? "deferred" : "answered";
    if (!deferred) this.answer?.resolve(value);
    else if (this.answer) this.read();
  }
  fail(error: unknown): void {
    if (this.settled) return;
    this.result = error;
    this.state = "failed";
    this.answer?.reject(error);
  }
  get settled(): boolean { return this.state === "answered" || this.state === "failed"; }
  dispose(): void {
    if (this.disposed) return;
    if (this.state === "waiting" && !_rpcDisposeCancels()) return;
    this.disposed = true;
    if (this.state !== "failed") _disposeResult(this.result);
    this.fail(new DOMException(_rpcCanceled, "AbortError"));
  }
}

Object.assign(RpcPath.prototype, _RPC_TRAPS);
Object.assign(RpcPending.prototype, _RPC_TRAPS);

const _rpcOps = (keys: string[], args?: unknown[]): RpcOp[] => {
  const path = args ? keys.slice(0, -1) : keys;
  const ops: RpcOp[] = path.map((key) => ({ op: "get", key }));
  if (args) ops.push({ op: "call", method: keys.at(-1) ?? null, args });
  return ops;
};

// Only calls connected by a result travel together. Unrelated requests can still run
// concurrently, even on the same connection.
const _dispatchRpc = (batch: RpcPending[]): void => {
  const call = batch[0], path = call.path, keys = path.keys, head = path.endpoint.head;
  if (batch.length > 1 || path.parent || call.inputs || keys.length > 1 || typeof head === "function") {
    for (const one of batch) one.batch = null;
    _dispatchPipeline(batch);
    return;
  }
  call.batch = null;
  if (call.disposed) return;
  // Nothing joined, as is usual: one call in the plain format.
  const get = call.args ? undefined : true;
  try { _ask(call, (id) => _rpcEncode({ ...head, id, since: call.event?.since, method: keys[0] ?? null, get }, call.args ?? [])); } catch (e) { call.reject(e); }
};

const _dispatchPipeline = async (calls: RpcPending[]): Promise<void> => {
  calls.sort((a, b) => a.order - b.order);
  try {
    const indices = new Map<RpcPending, number>();
    const steps: RpcStep[] = [];
    const active: RpcPending[] = [];
    // A branch or a dup may still need a result whose original promise was disposed.
    const needed = new Set(calls.filter((call) => !call.disposed));
    for (let i = calls.length - 1; i >= 0; i--) {
      const call = calls[i];
      if (!needed.has(call)) continue;
      if (call.path.parent) needed.add(call.path.parent);
      for (const input of call.inputs?.values() ?? []) needed.add(input);
    }
    for (const call of calls) {
      if (!needed.has(call)) continue;
      const { parent, keys } = call.path;
      const on = parent ? indices.get(parent) : -1;
      const args = call.args?.slice();
      const refs: [number, number][] = [];
      for (const [i, input] of call.inputs ?? []) {
        const index = indices.get(input);
        if (index === undefined) args![i] = await input.read();
        else {
          args![i] = null;
          refs.push([i, index]);
          steps[index].intermediate = true;
        }
      }
      const ops = _rpcOps(keys, args);
      if (on === undefined) {
        // A chain extended after the send continues on the already pending answer.
        const value = await parent!.read();
        call.finish(await _runRpcOps(value, ops));
        continue;
      }
      if (on >= 0) steps[on].intermediate = true;
      indices.set(call, steps.length);
      active.push(call);
      steps.push({ on, ops, refs, intermediate: false });
    }
    if (!active.length) return;
    const endpoint = active[0].path.endpoint;
    const head = typeof endpoint.head === "function" ? await endpoint.head() : endpoint.head;
    const first = steps[0].ops[0];
    const method = first.op === "get" ? first.key : first.method;
    if (steps.length === 1 && steps[0].ops.length === 1) {
      const result = await _rpcExchange({ ...head, method, get: first.op === "get" }, first.op === "get" ? [] : first.args);
      active[0].finish(result);
      return;
    }
    for (let i = 0; i < steps.length; i++) {
      if (active[i].observed) steps[i].intermediate = false;
    }
    const replies = await _rpcExchange({ ...head, method, pipeline: true }, steps, _readRpcReplies);
    if (!Array.isArray(replies) || replies.length !== active.length) throw new TypeError("Invalid RPC reply");
    for (let i = 0; i < active.length; i++) {
      const reply: RpcReply = replies[i];
      if ("error" in reply) {
        const error = _makeError(reply.error.name, reply.error.message);
        active[i].fail(Object.assign(error, { remote: true }));
      } else {
        active[i].finish(reply.value, reply.deferred);
      }
    }
  } catch (error) {
    for (const call of calls) call.fail(error);
  } finally {
    for (const call of calls) call.held?.[Symbol.dispose]();
  }
};

const _noRpcMember = (name: string): TypeError => new TypeError('The RPC receiver does not implement the method "' + name + '".');

const _reservedRpcMember = (name: string): TypeError => new TypeError("'" + name + "' is a reserved method and cannot be called over RPC.");

// By prototype, the names that are methods of the program's class. Looking that up is most of what a short call does.
const _rpcMethods = new WeakMap<object, Set<string>>();
const _rpcMethod = (target: object, name: string): ObjectMethod => {
  const proto = Object.getPrototypeOf(target);
  const wrapped = _rpcStubTargets.has(target);
  let known = wrapped ? undefined : _rpcMethods.get(proto);
  // Not from the instance, whose own fields are no methods.
  if (known?.has(name)) return proto[name];
  const method = _rpcMember(target, name);
  if (typeof method !== "function") throw new TypeError('"' + name + '" is not a function.');
  if (!wrapped) {
    let owner = proto;
    while (owner && !Object.hasOwn(owner, name)) owner = Object.getPrototypeOf(owner);
    if (owner && Object.getOwnPropertyDescriptor(owner, name)?.value === method) {
      if (!known) _rpcMethods.set(proto, known = new Set());
      known.add(name);
    }
  }
  return method as ObjectMethod;
};

// Only application prototypes expose a target's interface. In particular an instance
// field (including ctx and env) cannot shadow or add a method. Data uses own keys only.
const _rpcMember = (target: unknown, name: string): unknown => {
  if (name.startsWith("_") || name === "prototype" || Object.hasOwn(Object.prototype, name)) throw _noRpcMember(name);
  if (name === "dup" || (target instanceof DurableObject && _HANDLERS.includes(name)) ||
      (target instanceof WorkerEntrypoint && _ENTRYPOINT_HANDLERS.includes(name))) {
    throw _reservedRpcMember(name);
  }
  while (target !== null && (typeof target === "object" || typeof target === "function") && _rpcStubTargets.has(target)) {
    target = _rpcStubTargets.get(target);
  }
  if (target instanceof RpcTarget || target instanceof DurableObject || target instanceof WorkerEntrypoint) {
    for (let p = Object.getPrototypeOf(target); p && p !== Object.prototype && p !== RpcTarget.prototype &&
         p !== DurableObject.prototype && p !== WorkerEntrypoint.prototype; p = Object.getPrototypeOf(p)) {
      const field = Object.getOwnPropertyDescriptor(p, name);
      if (field) {
        if (field.get) return field.get.call(target);
        if (typeof field.value === "function") return field.value;
        break;
      }
    }
  } else if (target !== null && typeof target === "object" &&
             (Array.isArray(target) || Object.getPrototypeOf(target) === Object.prototype || Object.getPrototypeOf(target) === null) &&
             Object.hasOwn(target, name)) return Reflect.get(target, name);
  // Dynamic RPC stub proxies (e.g. capnweb's RpcStub/RpcPromise or wrapped targets)
  // expose methods via Proxy traps without own/prototype descriptors.
  if (target !== null && (typeof target === "function" || target instanceof RpcTarget) &&
      !Object.hasOwn(target, name) && !Object.hasOwn(Function.prototype, name) && name in target) {
    return Reflect.get(target as object, name);
  }
  throw _noRpcMember(name);
};

// A method may return a delegated binding or a forwarded capability.
const _rpcDestination = (value: unknown): RpcEndpoint | undefined => {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return;
  const remote = _capStubs.get(value);
  if (remote) return remote.endpoint;
  const to = _bindings.get(value);
  if (!to) return;
  if (!("$" in to)) return { head: { t: "req", kind: "rpc", to } };
  if (to.$ === "service") return { head: { t: "req", kind: "rpc", to: to.to, entrypoint: to.entrypoint, props: to.props } };
};

const _runRpcOps = async (target: unknown, ops: RpcOp[]): Promise<unknown> => {
  if (!ops.length) return typeof target === "function" ? _capStubs.get(target)?.dup() ?? target : target;
  const path: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const name = op.op === "get" ? op.key : op.method;
    const remote = _rpcDestination(target);
    if (remote) {
      // A forwarded capability keeps its remaining path on the next link too.
      const keys: string[] = [];
      for (const step of ops.slice(i)) {
        if (step.op === "call") {
          if (step.method !== null) keys.push(step.method);
          return new RpcPending(new RpcPath(remote, keys), step.args).read();
        }
        keys.push(step.key);
      }
      return new RpcPending(new RpcPath(remote, keys)).read();
    }
    if (name !== null) path.push(name);
    const value = name === null ? target : _rpcMember(target, name);
    if (op.op === "call") {
      if (typeof value !== "function") throw new TypeError('"' + (path.join(".") || "(this)") + '" is not a function.');
      return Reflect.apply(value, name === null ? undefined : target, op.args);
    }
    if (i === ops.length - 1) return typeof value === "function" && !_capStubs.has(value) ? value.bind(target) : value;
    target = await value;
    if (target === null || (typeof target !== "object" && typeof target !== "function")) throw _noRpcMember(op.key);
  }
};

const _rpcStep = (step: unknown, index: number): RpcStep => {
  const invalid = () => new TypeError("Invalid RPC pipeline");
  if (!step || typeof step !== "object" || !("on" in step && typeof step.on === "number" && Number.isInteger(step.on) &&
      step.on >= -1 && step.on < index && "ops" in step && Array.isArray(step.ops) && "refs" in step &&
      Array.isArray(step.refs) && "intermediate" in step && typeof step.intermediate === "boolean")) throw invalid();
  const { on, ops, refs, intermediate } = step;
  if (!ops.length && on === -1) throw invalid();
  for (const [i, op] of ops.entries()) {
    if (op?.op === "get" && typeof op.key === "string") continue;
    if (op?.op !== "call" || i !== ops.length - 1 || (typeof op.method !== "string" && op.method !== null) || !Array.isArray(op.args)) throw invalid();
  }
  const last = ops.at(-1);
  for (const ref of refs) {
    if (!Array.isArray(ref) || ref.length !== 2 || !Number.isInteger(ref[0]) || !Number.isInteger(ref[1]) ||
        ref[0] < 0 || last?.op !== "call" || ref[0] >= last.args.length || ref[1] < 0 || ref[1] >= index) throw invalid();
  }
  return { on, ops, refs, intermediate };
};

// The method that a plain call of one method is for, without pipeline or property.
const _simpleRpc = (target: object, head: FrameHead): ObjectMethod | undefined => {
  const name = head.method;
  if (head.pipeline || head.get || typeof name !== "string" || _capStubs.has(target) || _rpcStubTargets.has(target)) return;
  return _rpcMethod(target, name);
};
const _serveRpc = async (target: object, head: FrameHead, args: unknown[]): Promise<void> => {
  const response = { t: "res", id: head.id };
  const forwarded = _capStubs.get(target);
  if (!head.pipeline) {
    const name = head.method;
    if (typeof name !== "string" && (name !== null || head.get)) throw new TypeError("Invalid RPC method");
    const result = await _runRpcOps(target, _rpcOps(name === null ? [] : [name], head.get ? undefined : args));
    try { _rpcEncode(response, result); }
    finally { if (forwarded) _disposeResult(result); }
    return;
  }
  // Array.map supplies each step with its index, which bounds its backward references.
  const steps = args.map(_rpcStep);
  const replies: RpcReply[] = [];
  const at = (index: number): unknown => {
    if (index === -1) return target;
    const reply = replies[index];
    if ("error" in reply) throw _makeError(reply.error.name, reply.error.message);
    return reply.value;
  };
  try {
    if (forwarded) {
      // Preserve the pipeline when a stub has crossed another VM. The export's
      // in-flight reference keeps its imported handle live for this request.
      const source = forwarded.endpoint.head;
      const fields = typeof source === "function" ? await source() : source;
      const rows = await _rpcExchange({ ...fields, method: head.method, pipeline: true }, steps, _readRpcReplies);
      if (!Array.isArray(rows) || rows.length !== steps.length) throw new TypeError("Invalid RPC reply");
      replies.push(...rows);
    } else for (const { on, ops, refs } of steps) {
      try {
        const last = ops.at(-1);
        if (last?.op === "call") for (const [slot, index] of refs) last.args[slot] = at(index);
        replies.push({ value: await _runRpcOps(at(on), ops) });
      } catch (e) { replies.push({ error: _failure(e) }); }
    }
    // Never clone an intermediate data graph merely to keep the promise reusable.
    // If the caller later awaits it, the returned function materializes it once.
    const handles = new Map<object, number>();
    _rpcSend(response, () => JSON.stringify(replies.map((reply, i) => {
      if ("error" in reply) return reply;
      const { value } = reply;
      // Fluent methods often return the same receiver dozens of times. Give the
      // caller independent shares of one handle instead of exhausting the frame.
      if ((typeof value === "function" && !_bindings.has(value)) || value instanceof RpcTarget) {
        const previous = handles.get(value);
        if (previous !== undefined) return { duplicate: previous };
        handles.set(value, i);
      }
      const deferred = !forwarded && !head.caps && steps[i].intermediate && value !== null &&
        typeof value === "object" && !(value instanceof RpcTarget) && !_bindings.has(value) && !(Symbol.dispose in value);
      const text = _encode(deferred ? () => value : value, _rpcWrite);
      return { text, deferred: deferred || reply.deferred, caps: _attachments?.caps.length ?? 0, streams: _attachments?.streams.length ?? 0 };
    })));
  } finally {
    if (forwarded) for (const reply of replies) if ("value" in reply) _disposeResult(reply.value);
  }
};

// Each result owns its own slice of the attachments, even if another branch of
// the same pipeline received a handle to the same target.
const _readRpcReplies = (text: string, received: Received): RpcReply[] => {
  let cap = 0, stream = 0;
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new TypeError("Invalid RPC reply");
  const replies: RpcReply[] = [];
  for (const row of rows) {
    if ("error" in row) {
      replies.push({ error: row.error });
      continue;
    }
    if ("duplicate" in row) {
      const original = replies[row.duplicate];
      const handle = original && "value" in original && typeof original.value === "function" && _capStubs.get(original.value);
      if (!handle) throw new TypeError("Invalid RPC duplicate");
      replies.push({ value: handle.dup() });
      continue;
    }
    const value = _rpcRevive(row.text, received);
    const caps = received.caps.slice(cap, row.caps);
    const streams = received.streams.slice(stream, row.streams);
    cap = row.caps;
    stream = row.streams;
    const dispose = caps.length || streams.length ? () => _disposeReceived(caps, streams) : _disposesNothing;
    replies.push({ value: _rpcResult({ value, dispose }), deferred: row.deferred });
  }
  return replies;
};

// A promise can outlive its first dependent call. Keep unclaimed handles for the
// invocation, including waitUntil, then give them back without relying on GC.
const _keepRpcResult = (call: RpcPending): void => {
  const { event } = call;
  if (!event) return _disposeResult(call.result);
  if (event.rpc) return void event.rpc.push(call);
  event.rpc = [call];
  _releaseRpcResults(event, event.rpc);
};
const _releaseRpcResults = async (event: EventState, calls: RpcPending[]): Promise<void> => {
  try { await event.handler; } catch { /* Its caller has the error. */ }
  for (const work of event.waiting ?? []) await work;
  event.rpc = undefined;
  for (const call of calls) if (!call.observed && call.state !== "failed") _disposeResult(call.result);
};
