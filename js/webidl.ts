// These are native in Bless. Keep their internal slots and install the Workers
// descriptors on the same prototypes, including those used by the engine itself.
for (const ctor of [
  Headers, File, FormData, URL, URLSearchParams, TextEncoder, TextDecoder,
  Event, EventTarget, CustomEvent, AbortController, AbortSignal,
  ReadableStream, ReadableStreamDefaultReader, ReadableStreamDefaultController,
  ReadableStreamBYOBReader, ReadableStreamBYOBRequest, ReadableByteStreamController,
  WritableStream, WritableStreamDefaultWriter, WritableStreamDefaultController,
  TransformStream, TransformStreamDefaultController, CountQueuingStrategy, ByteLengthQueuingStrategy,
  TextEncoderStream, TextDecoderStream, FixedLengthStream, IdentityTransformStream,
  CompressionStream, DecompressionStream, crypto.DigestStream, CryptoKey, SubtleCrypto,
]) _bindingClass(ctor);
// Keep the standard read-only tag on Blob and the standard Headers API.
// Workers also exposes the obsolete Headers.getAll(), which the web removed.
_bindingMethods(Blob.prototype);
_setTag(MessagePort.prototype, "MessagePort");

for (const ctor of [WorkerGlobalScope, ServiceWorkerGlobalScope, PromiseRejectionEvent, ScheduledEvent, TailEvent]) {
  _bindingClass(ctor);
}
_setTag(_globalThis, "ServiceWorkerGlobalScope");
Object.defineProperty(_globalThis, "origin", { value: "null", configurable: true });
_setTag(console, "console");
Object.assign(console, {
  profile() {}, profileEnd() {}, timeStamp() {},
  context() { return { ...console }; },
});

Object.assign(URL, {
  createObjectURL(): never { throw new Error("URL.createObjectURL() is not implemented"); },
  revokeObjectURL(): never { throw new Error("URL.revokeObjectURL() is not implemented"); },
});

// Bless has separate native receivers for these streams. Workers exposes one
// pair of inherited accessors, so dispatch each to the original slot reader.
for (const name of ["readable", "writable"]) {
  const getters = new Map<object, () => unknown>();
  for (const ctor of [
    TransformStream, IdentityTransformStream, FixedLengthStream,
    CompressionStream, DecompressionStream, TextEncoderStream, TextDecoderStream,
  ]) {
    const proto = ctor.prototype;
    const get = Object.getOwnPropertyDescriptor(proto, name)?.get;
    if (get) getters.set(proto, get);
    if (ctor === TransformStream) continue;
    Reflect.deleteProperty(proto, name);
    if (ctor !== FixedLengthStream) Object.setPrototypeOf(proto, TransformStream.prototype);
  }
  Object.defineProperty(TransformStream.prototype, name, {
    configurable: true, enumerable: true,
    get(this: object) {
      for (let proto = Object.getPrototypeOf(this); proto; proto = Object.getPrototypeOf(proto)) {
        const get = getters.get(proto);
        if (get) return get.call(this);
      }
      throw _illegalInvocation();
    },
  });
}

// A live request always needs at least one byte. Bless exposes the view but
// keeps a larger minimum from read({ min }) in its private pull descriptor.
const _byobView = Object.getOwnPropertyDescriptor(ReadableStreamBYOBRequest.prototype, "view")!.get!;
Object.defineProperty(ReadableStreamBYOBRequest.prototype, "atLeast", {
  configurable: true, enumerable: true,
  get(this: ReadableStreamBYOBRequest) { return _byobView.call(this) === null ? null : 1; },
});

// Some JSG records expose read-only data in insertion order. Retain the
// native prototype for engine-created records that still read their slots.
const _recordClass = (native: new (...args: never[]) => object, fields: string[]) => {
  function RecordClass(...args: unknown[]) {
    if (!new.target) throw new TypeError("Illegal constructor");
    const value = Reflect.construct(native, args);
    for (const field of fields) Object.defineProperty(value, field, _recordField(Reflect.get(value, field)));
    return Object.setPrototypeOf(value, new.target.prototype);
  }
  Object.defineProperty(RecordClass, "name", { value: native.name });
  Object.setPrototypeOf(RecordClass.prototype, Object.getPrototypeOf(native.prototype));
  Object.setPrototypeOf(native.prototype, RecordClass.prototype);
  Object.defineProperty(RecordClass, "prototype", { writable: false });
  _setTag(RecordClass.prototype, native.name);
  return RecordClass;
};

// Keep native errors (including exceptions thrown by the engine) instanceof
// DOMException. The constructor itself has Function.prototype as its parent.
type ExceptionConstructor = typeof DOMException;
const _exceptions = new WeakMap<object, DOMException>();
const _exceptionClass = (native: ExceptionConstructor) => {
  // Native errors always serialize name and message first. A record preserves
  // the Workers field order, and the private brand keeps Error.isError exact.
  const isNativeError = Error.isError;
  Object.defineProperty(Error, "isError", {
    value: function isError(value: unknown): boolean {
      return isNativeError(value) || (typeof value === "object" && value !== null && _exceptions.has(value));
    },
  });
  function DOMException(this: object, ...args: ConstructorParameters<typeof native>) {
    if (!new.target) throw new TypeError("Illegal constructor");
    const error = new native(...args);
    _exceptions.set(this, error);
    const { code, name, message } = error;
    Object.defineProperties(this, {
      code: _recordField(code), name: _recordField(name), message: _recordField(message),
      stack: { get: () => error.stack, set: (value: string) => { error.stack = value; }, enumerable: true, configurable: true },
    });
  }
  Object.defineProperty(DOMException, "prototype", { value: native.prototype, writable: false });
  Object.defineProperty(native.prototype, "constructor", { value: DOMException });
  _setTag(native.prototype, "DOMException");
  const codes = Object.keys(native).sort((a, b) => Reflect.get(native, a) - Reflect.get(native, b));
  for (const key of codes) Object.defineProperty(DOMException, key, Object.getOwnPropertyDescriptor(native, key)!);
  return DOMException;
};

// MessageChannel creates native events. Keep their slot readers and make
// them instances of the same constructor used for validated initializers.
Object.setPrototypeOf(MessageEvent.prototype, _MessageEvent.prototype);
Object.defineProperty(MessageEvent.prototype, "constructor", { value: _MessageEvent });
const _webRecords = {
  MessageEvent: _MessageEvent,
  CloseEvent: _recordClass(CloseEvent, ["wasClean", "reason", "code"]),
  MessageChannel: _recordClass(MessageChannel, ["port2", "port1"]),
  DOMException: _exceptionClass(DOMException),
};

// Reuse the native key and its private material. Only the public metadata
// moves from slot readers to own properties when a key leaves Web Crypto.
const _keyAttributes = ["usages", "algorithm", "extractable", "type"].map((name) => {
  const get = Object.getOwnPropertyDescriptor(CryptoKey.prototype, name)!.get!;
  Reflect.deleteProperty(CryptoKey.prototype, name);
  return { name, get };
});
const _exposeKey = (key: CryptoKey): CryptoKey => {
  for (const { name, get } of _keyAttributes) Object.defineProperty(key, name, _recordField(get.call(key)));
  return key;
};
for (const name of ["generateKey", "importKey", "deriveKey", "unwrapKey"] as const) {
  const method = SubtleCrypto.prototype[name];
  Object.defineProperty(SubtleCrypto.prototype, name, {
    value: { async [name](this: SubtleCrypto, ...args: never[]) {
      const result = await Reflect.apply(method, this, args);
      if (result instanceof CryptoKey) return _exposeKey(result);
      _exposeKey(result.privateKey);
      _exposeKey(result.publicKey);
      return result;
    } }[name],
  });
}
_cloneHost.copy = (object) => {
  const error = _exceptions.get(object);
  if (error) return Reflect.construct(_webRecords.DOMException, [error.message, error.name]);
  if (object instanceof CryptoKey) {
    try { _keyAttributes[0].get.call(object); } catch { return undefined; }
    throw new DOMException('Could not serialize object of type "CryptoKey". This type does not support serialization.', "DataCloneError");
  }
  return undefined;
};
const _cryptoProto = Object.getPrototypeOf(crypto);
const _subtle = crypto.subtle;
Object.defineProperty(_cryptoProto, "subtle", { get() {
  if (this !== crypto) throw _illegalInvocation();
  return _subtle;
}, enumerable: true, configurable: true });
Object.assign(_cryptoProto, { DigestStream: crypto.DigestStream });
Reflect.deleteProperty(crypto, "DigestStream");
_bindingClass(_cryptoProto.constructor);
