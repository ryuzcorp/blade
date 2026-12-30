// Inspection supplies proxy targets without entering any guest trap. All
// remaining properties are read as descriptors, never through accessors.
const _errorInspection = __ps_lib("types") as {
  look(value: unknown): [string, ...unknown[]] | undefined;
  types: { isNativeError(value: unknown): boolean; isDate(value: unknown): boolean; isRegExp(value: unknown): boolean; isTypedArray(value: unknown): boolean };
};
const _errorData = (value: object, key: PropertyKey): PropertyDescriptor | undefined => {
  for (let current: object | null = value; current !== null; current = Object.getPrototypeOf(current)) {
    if (_errorInspection.look(current)?.[0] === "proxy") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return descriptor;
  }
};
const _errorTypedTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)!.get!;
const _errorDescription = (value: unknown): string => {
  let target = value;
  let proxy = false;
  for (;;) {
    const info = _errorInspection.look(target);
    if (info?.[0] !== "proxy") break;
    proxy = true;
    target = info[1];
  }
  if (typeof target === "function") return Function.prototype.toString.call(target);
  if (target === null || typeof target !== "object") return String(target);
  if (_errorInspection.types.isNativeError(target)) {
    const name = _errorData(target, "name")?.value;
    const message = _errorData(target, "message")?.value;
    const title = typeof name === "string" ? name : "Error";
    return typeof message === "string" && message !== "" ? `${title}: ${message}` : title;
  }
  const toString = _errorData(target, "toString");
  if (toString?.value === Object.prototype.toString) {
    const ctor = _errorData(target, "constructor")?.value;
    const name = typeof ctor === "function" ? _errorData(ctor, "name")?.value : undefined;
    return `#<${typeof name === "string" && name ? name : "Object"}>`;
  }
  const tag = _errorData(target, Symbol.toStringTag)?.value;
  let name = typeof tag === "string" ? tag : "Object";
  if (typeof tag !== "string" && !proxy) {
    if (Array.isArray(target)) name = "Array";
    else if (_errorInspection.types.isDate(target)) name = "Date";
    else if (_errorInspection.types.isRegExp(target)) name = "RegExp";
    else if (_errorInspection.types.isTypedArray(target)) name = _errorTypedTag.call(target);
  }
  return `[object ${name.length > 1000 ? name.slice(0, 1000) + "<...>" : name}]`;
};
const _reportError = {
  reportError(error: unknown): void {
    if (!arguments.length) throw new TypeError("Failed to execute 'reportError' on 'ServiceWorkerGlobalScope': parameter 1 is not of type 'Value'.");
    const message = "Uncaught " + _errorDescription(error);
    const event = new ErrorEvent("error", { error, message, cancelable: true });
    Object.defineProperty(event, "error", { value: error, enumerable: true, configurable: true });
    Object.defineProperties(event, {
      target: { value: _globalThis }, currentTarget: { get: () => event.eventPhase ? _globalThis : null },
      isTrusted: { value: true },
    });
    if (_globalEvents.dispatchEvent(event)) console.error(message);
  },
}.reportError;
