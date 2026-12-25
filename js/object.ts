// Durable Object classes, ids and stubs.

/// What a Durable Object may be built from: its context, and the worker's environment.
type Env = Record<string, unknown>;
interface DurableObjectCtx {
  readonly props: Record<string, unknown>;
  readonly exports: Record<string, unknown>;
  id: DurableObjectId;
  storage: DurableObjectStorage;
  waitUntil: (work: unknown) => void;
  blockConcurrencyWhile: (run: () => unknown) => Promise<unknown>;
}
/// A class an app exports for a binding: constructed with its context and environment.
type ObjectClass = new (ctx: DurableObjectCtx, env: Env) => DurableObject;

/// Where an RPC goes: the class, the hex id, and the name the id was made from or null.
interface RpcTarget {
  cls: string;
  obj: string;
  name: string | null;
}

class DurableObject {
  declare ctx: DurableObjectCtx;
  declare env: Env;
  constructor(ctx: DurableObjectCtx, env: Env) { this.ctx = ctx; this.env = env; }
}

class DurableObjectId {
  declare _hex: string;
  declare name: string | undefined;
  constructor(hex: string, name: string | undefined) { this._hex = hex; this.name = name; }
  toString(): string { return this._hex; }
  equals(other: unknown): boolean { return other instanceof DurableObjectId && other._hex === this._hex; }
}

// Handlers the runtime calls, which a stub must not.
const _HANDLERS = ["constructor", "fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError"];

// The methods a caller may use: those of the program's classes, not of Object or DurableObject.
// A class that does not extend DurableObject answers null so stubs report RPC is unsupported.
const _rpcNames = (Class: ObjectClass): string[] | null => {
  if (!(Class.prototype instanceof DurableObject)) return null;
  const names = new Set<string>();
  for (let p = Class.prototype; p && p !== DurableObject.prototype && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const name of Object.getOwnPropertyNames(p)) {
      if (typeof (Object.getOwnPropertyDescriptor(p, name) as { value?: unknown }).value === "function" && !_HANDLERS.includes(name)) names.add(name);
    }
  }
  return [...names];
};

const _compatibilityFlags: Record<string, boolean> = {};
const _Cloudflare = { compatibilityFlags: _compatibilityFlags };
const _globalEvents = new EventTarget();
const _addEventListener = (type: string, callback: unknown, options?: boolean | AddEventListenerOptions): void => {
  _globalEvents.addEventListener(type, callback, options);
};
const _removeEventListener = (type: string, callback: unknown, options?: boolean | { capture?: unknown }): void => {
  _globalEvents.removeEventListener(type, callback, options);
};

const _rpcDisposeCancels = (): boolean =>
  _flags.has("rpc_dispose_cancels_call") && !_flags.has("no_rpc_dispose_cancels_call");
const _hasExtraHandlers = (): boolean => _flags.has("service_binding_extra_handlers");

const _DISPOSES_NOTHING = { value: (): void => {}, configurable: true };
// With `using`, or a call of its Symbol.dispose, a promise can cancel the call it is for.
const _disposableCall = (run: () => Promise<unknown>, cancelMessage: string): Promise<unknown> => {
  if (!_rpcDisposeCancels()) return Object.defineProperty(run(), Symbol.dispose, _DISPOSES_NOTHING);
  let settled = false;
  const { promise, resolve, reject } = Promise.withResolvers();
  // A microtask later, so that what is disposed at once never runs.
  queueMicrotask(() => {
    if (settled) return;
    run().then(
      (v) => { settled = true; resolve(v); },
      (e) => { settled = true; reject(e); },
    );
  });
  return Object.defineProperty(promise, Symbol.dispose, {
    value: () => {
      if (settled) return;
      settled = true;
      // `using` disposes without waiting for it.
      promise.catch(() => {});
      reject(new DOMException(cancelMessage, "AbortError"));
    },
    configurable: true,
  });
};

const _rpcSend = async (to: RpcTarget, method: string, args: unknown[]): Promise<unknown> => {
  const { head, payload } = await _call((id) => { _sendText({ t: "req", id, to, kind: "rpc", method }, _encode(args)); });
  return _decode(await _textOf(head, payload));
};
const _rpc = (to: RpcTarget, method: string, args: unknown[]): Promise<unknown> =>
  _disposableCall(() => _rpcSend(to, method, args), "The RPC call was canceled because its promise was disposed.");

interface RpcStub {
  id: DurableObjectId;
  name: string | undefined;
  fetch: (input: string | Request, init?: RequestInit) => Promise<Response>;
}
const _NO_DO_RPC =
  "The receiving Durable Object does not support RPC, because its class was not declared with `extends DurableObject`. " +
  "In order to enable RPC, make sure your class extends the special class `DurableObject`, which can be imported from the module \"cloudflare:workers\".";

// For a class whose methods only the other Worker knows.
const _rpcProxy = <T extends object>(stub: T, call: (method: string, args: unknown[]) => Promise<unknown>): T =>
  new Proxy(stub, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol" || Object.hasOwn(target, prop)) return Reflect.get(target, prop, receiver);
      if (prop === "then" || prop === "toJSON") return undefined;
      return (...args: unknown[]): Promise<unknown> => call(prop, args);
    },
  });

const _makeStub = (cls: string, id: DurableObjectId, names: string[] | null | undefined): RpcStub => {
  const to: RpcTarget = { cls, obj: id._hex, name: id.name ?? null };
  const stub: RpcStub = {
    id,
    name: id.name,
    fetch: async (input: string | Request, init?: RequestInit): Promise<Response> =>
      _fetch(to, input instanceof Request && init === undefined ? input : new Request(input, init)),
  };
  if (names === undefined) return _rpcProxy(stub, (method, args) => _rpc(to, method, args));
  if (names === null) return _rpcProxy(stub, () => { throw new TypeError(_NO_DO_RPC); });
  // One method per method of the class it points at: a Proxy would run a trap for every call.
  for (const name of names) (stub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name] = (...args: unknown[]): Promise<unknown> => _rpc(to, name, args);
  return stub;
};

const _idFromName = (cls: string, name: string): DurableObjectId => new DurableObjectId(__blade_id(cls, name), name);

interface DurableObjectNamespace {
  idFromName: (name: string) => DurableObjectId;
  idFromString: (hex: string) => DurableObjectId;
  newUniqueId: () => DurableObjectId;
  get: (id: DurableObjectId, options?: unknown) => RpcStub;
  getByName: (name: string, options?: unknown) => RpcStub;
}
// `rpcNames` is asked once, when the first stub is made: by then the program has loaded.
const _makeNamespace = (cls: string, rpcNames?: () => string[] | null): DurableObjectNamespace => {
  let names: string[] | null | undefined = undefined;
  const get = (id: DurableObjectId, rawOptions?: unknown): RpcStub => {
    if (!(id instanceof DurableObjectId)) throw new TypeError("get() takes a DurableObjectId");
    const options = _checkDict(rawOptions, "get", "DurableObjectNamespace", 2, "GetDurableObjectOptions");
    if (options.locationHint === "offpeak" && !_flags.has("offpeak_location_hint")) {
      throw new TypeError("get called with an unsupported locationHint: \"offpeak\"");
    }
    if (names === undefined && rpcNames) names = rpcNames();
    return _makeStub(cls, id, names);
  };
  return {
    idFromName: (name: unknown): DurableObjectId => _idFromName(cls, String(name)),
    idFromString(hex: string): DurableObjectId {
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("Invalid Durable Object ID: must be 64 hex digits");
      return new DurableObjectId(hex, undefined);
    },
    newUniqueId: (): DurableObjectId => new DurableObjectId(crypto.getRandomValues(new Uint8Array(32)).toHex(), undefined),
    get,
    getByName: (name: unknown, options?: unknown): RpcStub => get(_idFromName(cls, String(name)), options),
  };
};

// A stub for the built-in object that serves a binding; js/system/ has their classes.
const _systemStub = (cls: string, name: string, methods: string[]): RpcStub & Record<string, (...args: unknown[]) => Promise<unknown>> =>
  _makeStub(cls, _idFromName(cls, name), methods) as RpcStub & Record<string, (...args: unknown[]) => Promise<unknown>>;
