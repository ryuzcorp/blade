// The names a program sees beyond the VM's own.
_defineGlobals({
  console, crypto, performance, fetch, Request, Response, Body, Blob, File, FormData, CryptoKey, caches, Cache, CacheStorage,
  HTMLRewriter, WebSocket, WebSocketPair, WebSocketRequestResponsePair, EventSource,
  ..._webTimers, scheduler, queueMicrotask,
  Event, EventTarget, CustomEvent, ErrorEvent: _ErrorEvent, AbortController, AbortSignal: _illegalConstructor(AbortSignal), ..._webRecords,
  ReadableStream, ReadableStreamDefaultReader, ReadableStreamDefaultController,
  ReadableStreamBYOBReader, ReadableStreamBYOBRequest, ReadableByteStreamController,
  WritableStream, WritableStreamDefaultWriter, WritableStreamDefaultController,
  TransformStream, TransformStreamDefaultController, CountQueuingStrategy, ByteLengthQueuingStrategy,
  TextEncoderStream, TextDecoderStream, FixedLengthStream, IdentityTransformStream,
  CompressionStream, DecompressionStream, URLPattern, MessagePort,
  ExtendableEvent, FetchEvent, ScheduledEvent, TailEvent, TraceEvent: TailEvent, PromiseRejectionEvent,
  WorkerGlobalScope, ServiceWorkerGlobalScope, Cloudflare: _Cloudflare,
  reportError: _reportError, dispatchEvent: _globalEvents.dispatchEvent.bind(_globalEvents),
  addEventListener(type: string, callback: unknown, options?: boolean | AddEventListenerOptions) {
    _addEventListener(type, _errorCallback(type, callback), options);
  },
  removeEventListener(type: string, callback: unknown, options?: boolean | { capture?: boolean }) {
    _removeEventListener(type, _errorCallback(type, callback), options);
  },
  self: _globalThis,
});
return _start;
})()
