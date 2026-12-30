// Keep the VM's native Event and EventTarget slots. Workerd exposes the
// MessageEvent initializer as own properties and snapshots the port list.
const _checkConstructorInit = (type: string, count: number, init: unknown, dict: string): void => {
  if (!count) throw new TypeError("Failed to construct '" + type + "': constructor parameter 1 is not of type 'string'.");
  if (init != null && typeof init !== "object" && typeof init !== "function") {
    throw new TypeError("Failed to construct '" + type + "': constructor parameter 2 is not of type '" + dict + "'.");
  }
};

const _MessageEvent = class MessageEvent extends Event {
  declare readonly data: unknown;
  declare readonly origin: string;
  declare readonly lastEventId: string;
  declare readonly source: MessagePort | null;
  declare readonly ports: MessagePort[];
  constructor(...[type, init]: [string, MessageEventInit?]) {
    _checkConstructorInit("MessageEvent", arguments.length, init, "Initializer");
    super(type, init);
    const { data = null, origin = "", lastEventId = "", source = null, ports = [] } = init ?? {};
    if (source != null && !MessagePort.prototype.isPrototypeOf(source)) {
      throw new TypeError("Incorrect type for the 'source' field on 'Initializer': the provided value is not of type 'MessagePort'.");
    }
    if (!Array.isArray(ports)) {
      throw new TypeError("Incorrect type for the 'ports' field on 'Initializer': the provided value is not of type 'Array'.");
    }
    const copy = [];
    for (let i = 0; i < ports.length; i++) {
      const port = ports[i];
      if (!MessagePort.prototype.isPrototypeOf(port)) {
        throw new TypeError("Incorrect type for array element " + i + ": the provided value is not of type 'MessagePort'.");
      }
      copy.push(port);
    }
    for (const [key, value] of Object.entries({ ports: copy, source, lastEventId: String(lastEventId), origin: String(origin), data })) {
      Object.defineProperty(this, key, _recordField(value));
    }
  }
};
_bindingClass(_MessageEvent);

interface WorkerErrorInit extends EventInit {
  message?: string; filename?: string; lineno?: number; colno?: number; error?: unknown;
}
const _errorPosition = (value: number): number => {
  const position = Math.trunc(value);
  if (!Number.isFinite(position)) return 0;
  if (position < -2147483648 || position > 2147483647) {
    throw new TypeError("Value out of range. Must be between -2147483648 and 2147483647 (inclusive).");
  }
  return position;
};
const _ErrorEvent = class ErrorEvent extends Event {
  #message: string;
  #filename: string;
  #lineno: number;
  #colno: number;
  #error: unknown;
  constructor(...[type, init]: [string, WorkerErrorInit?]) {
    _checkConstructorInit("ErrorEvent", arguments.length, init, "ErrorEventInit");
    super(type, init);
    const { message = "", filename = "", lineno = 0, colno = 0, error } = init ?? {};
    this.#message = String(message);
    this.#filename = String(filename);
    this.#lineno = _errorPosition(lineno);
    this.#colno = _errorPosition(colno);
    this.#error = error;
  }
  get message(): string { return this.#message; }
  get filename(): string { return this.#filename; }
  get lineno(): number { return this.#lineno; }
  get colno(): number { return this.#colno; }
  get error(): unknown { return this.#error; }
};
_bindingClass(_ErrorEvent);

// User code must not run while describing an exception, even a revoked Proxy
// or an object with getters for name, message, toString or Symbol.toStringTag.
const { look: _look, types: _types } = __ps_lib("types") as {
  look(value: unknown): [string, unknown] | undefined;
  types: { isProxy(value: unknown): boolean; isNativeError(value: unknown): boolean; isTypedArray(value: unknown): boolean };
};
const _ownDescriptor = Object.getOwnPropertyDescriptor;
const _prototypeOf = Object.getPrototypeOf;
const _dataProperty = (object: object, key: PropertyKey): unknown => {
  for (let p = object; p && !_types.isProxy(p); p = _prototypeOf(p)) {
    const d = _ownDescriptor(p, key);
    if (d) return d.value;
  }
};
const _functionText = Function.prototype.toString;
const _objectText = Object.prototype.toString;
const _describeError = (value: unknown): string => {
  let proxy = false;
  while (_types.isProxy(value)) {
    value = _look(value)?.[1];
    proxy = true;
  }
  if (typeof value === "function") return _functionText.call(value);
  if (!value || typeof value !== "object") return String(value);
  if (_types.isNativeError(value)) {
    const name = _dataProperty(value, "name");
    const message = _dataProperty(value, "message");
    const type = typeof name === "string" ? name : "Error";
    return typeof message === "string" && message ? (type ? type + ": " : "") + message : type;
  }
  const ctor = _dataProperty(value, "constructor");
  const name = typeof ctor === "function" ? _dataProperty(ctor, "name") : undefined;
  if (_dataProperty(value, "toString") === _objectText && typeof name === "string" && name) return "#<" + name + ">";
  const tag = _dataProperty(value, Symbol.toStringTag);
  let kind = "Object";
  if (typeof tag === "string") kind = tag.length > 1000 ? tag.slice(0, 1000) + "<...>" : tag;
  else if (!proxy && Array.isArray(value)) kind = "Array";
  else if (!proxy && (ctor === Date || ctor === RegExp || _types.isTypedArray(value)) && typeof name === "string") kind = name;
  return "[object " + kind + "]";
};

// Error listeners run on the global scope, even though its listeners are held
// by a private EventTarget. Keep the same receiver wrapper for removal.
const _errorCallbacks = new WeakMap<object, (event: Event) => unknown>();
const _errorCallback = (type: string, callback: unknown): unknown => {
  if (type !== "error" || typeof callback !== "function") return callback;
  let bound = _errorCallbacks.get(callback);
  if (!bound) {
    bound = event => Reflect.apply(callback, _globalThis, [event]);
    _errorCallbacks.set(callback, bound);
  }
  return bound;
};
const _reportError = function reportError(...[error]: [unknown]): void {
  if (!arguments.length) throw new TypeError("Failed to execute 'reportError' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'Value'.");
  const message = "Uncaught " + _describeError(error);
  const event = new _ErrorEvent("error", { error, message, cancelable: true });
  Object.defineProperties(event, {
    target: { value: _globalThis }, currentTarget: { get: () => event.eventPhase ? _globalThis : null },
    isTrusted: { value: true },
  });
  if (_globalEvents.dispatchEvent(event)) console.error(message);
};
