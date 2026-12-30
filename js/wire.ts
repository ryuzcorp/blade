// Frames to and from the cell process; docs/architecture.md has their meaning. A frame leaves
// only after the turn that sent it has committed.

const { makeError: _makeError } = __ps_lib("clone") as { makeError(name: string, message: string): Error };
// The largest body sent with its head instead of as a stream, and the largest piece of a stream.
const _INLINE = 1048576;
const _PIECE = 65536;
const _CREDIT = 262144;

/// A frame head from the cell process: `t` names it, the rest depends on `t`.
interface FrameHead {
  t: string;
  streams?: number[];
  caps?: number[];
  [key: string]: unknown;
}

let _lastId = 0;
const _send = (head: FrameHead, payload?: Uint8Array | string | null): void => {
  if (head.t === "req" && !("since" in head)) head.since = _event()?.since;
  if (head.t === "req") _propagateTrace(head);
  __blade_send(payload ?? null, head);
};

// What belongs to the event that a program works on. It is the first pair of the async context, so
// it follows the work across turns, also through an AsyncLocalStorage.
interface EventState {
  /// The subrequests it may still make.
  remaining: number;
  /// When the client's request came that led to it, for a cell that is being replaced.
  since?: unknown;
  /// Its trace, if a tail worker wants one.
  run?: Invocation;
  otel?: OtelContext;
  /// Its `/tmp`, if the program has `node:fs`.
  files?: FsScope;
  hyperdrive?: Map<string, DatabaseAddress>;
  /// The handler, and what it gave to `waitUntil`, which can grow while one waits for it.
  handler?: unknown;
  waiting?: Promise<unknown>[];
  /// A response stream can still be consuming events after the handler returns.
  responseBody?: Promise<void>;
  sources?: Set<() => void>;
  /// Intermediate RPC answers that have not been claimed by awaiting their promises.
  rpc?: RpcPending[];
}
const _EVENT = {};
const _event = (): EventState | undefined => {
  const ctx = __ps_async_ctx_get() as AsyncContext;
  return ctx?.[0] === _EVENT ? ctx[1] as EventState : undefined;
};

// Counts the events. What the program sends goes out when it is done with one.
let _turn = 0;

let _subrequestLimit = 10_000;
const _chargeSubrequest = (event = _event()): void => {
  if (!event) return;
  if (event.remaining === 0) throw new Error("Too many subrequests.");
  event.remaining--;
};

// Requests this VM is waiting for.
interface FrameAnswer {
  head: FrameHead;
  payload: string;
}
interface RemoteFailure {
  name: string;
  message: string;
  broken?: boolean;
  dom?: boolean;
  value?: string;
}
const _brokenStubs = new WeakMap<object, RemoteFailure>();
const _remoteError = (failure: RemoteFailure, remote: boolean): unknown => {
  const { name, message, value, dom } = failure;
  const error = value ? _decode(value) : dom ? new DOMException(message, name) : _makeError(name, message);
  if (remote && error instanceof Object) Object.assign(error, { remote: true });
  return error;
};
interface FrameCall {
  /// What made the call, if it is known already.
  event?: EventState;
  /// The object's address in the stub that made the call.
  target?: object;
  rpc?: boolean;
  resolve: (answer: FrameAnswer) => void;
  reject: (reason: unknown) => void;
}
const _calls = new Map<number, FrameCall>();
// `send` sends the request under the number it gets.
const _ask = (call: FrameCall, send: (id: number) => void): void => {
  const failure = call.target && _brokenStubs.get(call.target);
  if (failure) return call.reject(_remoteError(failure, false));
  _chargeSubrequest(call.event);
  const id = ++_lastId;
  send(id);
  _calls.set(id, call);
};
const _call = (send: (id: number) => void, to?: unknown, rpc = false): Promise<FrameAnswer> => {
  const { promise, resolve, reject } = Promise.withResolvers<FrameAnswer>();
  _ask({ resolve, reject, target: _addressed(to), rpc }, send);
  return promise;
};
const _addressed = (to: unknown): object | undefined => to !== null && typeof to === "object" ? to : undefined;
const _answered = (head: FrameHead, payload: string): void => {
  const call = _calls.get(head.id as number);
  if (!call) return;
  _calls.delete(head.id as number);
  if (!head.error) return call.resolve({ head, payload });
  const failure = head.error as RemoteFailure;
  if (failure.broken && call.target) _brokenStubs.set(call.target, failure);
  call.reject(_remoteError(failure, !(failure.broken && call.rpc)));
};

// Bodies on their way out, by stream number.
interface OutgoingBody {
  credit: number;
  cancelled: boolean;
  wake: ((value?: unknown) => void) | null;
  reader: ReadableStreamDefaultReader;
}
const _outgoing = new Map<number, OutgoingBody>();
const _sendBody = (head: FrameHead, body: BodyData | undefined, signal?: AbortSignal | null): void => {
  if (body === null || body === undefined) return _send(head);
  const bytes = typeof body === "string" ? _utf8(body) : body;
  const response = head.t === "res" && head.headers !== undefined;
  if (head.kind === "http" || head.kind === "federated" || response) head.bodyLength = bytes instanceof Uint8Array ? bytes.length : _expectedLength(bytes);
  if (bytes instanceof Uint8Array && bytes.length <= _INLINE) return _send({ ...head, body: true }, bytes);
  const sid = ++_lastId;
  _send({ ...head, body: sid });
  const reader = (bytes instanceof Uint8Array ? ReadableStream.from([bytes]) : bytes).getReader();
  const abort = () => {
    const out = _outgoing.get(sid);
    if (!out || out.cancelled) return;
    _send({ t: "end", sid, error: "Upload aborted" });
    _stopBody(out, signal?.reason);
  };
  signal?.addEventListener("abort", abort);
  const sending = _holdFiles(_pump(sid, reader, head.to === "net" ? "upload" : (head.to as Partial<ObjectAddress> | undefined)?.cls === "$Cache" ? "cache" : "bytes", !(bytes instanceof Uint8Array)));
  const event = response && _event();
  if (event) event.responseBody = sending;
  if (signal) sending.finally(() => signal.removeEventListener("abort", abort));
};
const _wireBytes = (value: unknown): Uint8Array => {
  if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) throw new TypeError("This ReadableStream did not return bytes.");
  return _view(value);
};
const _pump = async (sid: number, reader: ReadableStreamDefaultReader, mode: "bytes" | "values" | "upload" | "cache", shared = mode !== "values"): Promise<void> => {
  const out: OutgoingBody = { credit: _CREDIT, cancelled: false, wake: null, reader };
  _outgoing.set(sid, out);
  try {
    for (;;) {
      const { done, value } = await _readNow(reader, shared);
      if (out.cancelled) return;
      if (done) return _send({ t: "end", sid });
      // Cache.put accepts string chunks and copies views before their producer can reuse them.
      let copied = false;
      let bytes = mode === "values" ? _valuePiece(value)
        : mode === "cache" ? _chunkBytes(value)
        : typeof value === "string" ? _utf8(value)
        : _wireBytes(value);
      for (let at = 0; at < bytes.length;) {
        const n = Math.min(_PIECE, bytes.length - at);
        // Sending less than that would make the credit come back in ever smaller amounts.
        while (out.credit < n) {
          // The producer runs in the meantime, and may write the next chunk to the same buffer.
          if (shared && !copied) { bytes = bytes.slice(at); at = 0; copied = true; }
          await new Promise((resolve) => { out.wake = resolve; });
          if (out.cancelled) return;
        }
        _send({ t: "data", sid }, bytes.subarray(at, at + n));
        out.credit -= n;
        at += n;
      }
    }
  } catch (e) {
    if (!out.cancelled) {
      // An errored source finishes a chunked HTTP upload at its last successful write.
      // Egress still rejects a premature end when the source promised a length.
      _send({ t: "end", sid, error: mode === "upload" ? undefined : _failure(e).message.slice(0, 4096) });
      reader.cancel(e).catch(() => {});
    }
  } finally {
    _outgoing.delete(sid);
  }
};
const _credited = ({ sid, bytes }: FrameHead): void => {
  const out = _outgoing.get(sid as number);
  if (!out) { _tcpHandleCredit(sid as number, bytes as number); return; }
  out.credit += bytes as number;
  out.wake?.();
};
const _cancelled = ({ sid, reason }: FrameHead): void => {
  const out = _outgoing.get(sid as number);
  if (!out) { _tcpHandleCancel(sid as number); return; }
  let why: unknown = new Error("The reader went away");
  if (typeof reason === "string") {
    try { why = _decode(reason); } catch { /* Even a malformed reason ends the stream. */ }
  }
  _stopBody(out, why);
};
const _stopBody = (out: OutgoingBody, why: unknown): void => {
  out.cancelled = true;
  out.wake?.();
  out.reader.cancel(why).catch(() => {});
};

// Bodies on their way in. Credit is returned as the program reads, so an unread body stops its
// sender instead of filling this VM.
interface IncomingBody {
  pieces: Uint8Array[];
  ended: boolean;
  error: string | null;
  wake: ((value?: unknown) => void) | null;
}
const _incoming = new Map<number, IncomingBody>();
const _receive = (sid: number, expectedLength?: number): ReadableStream<Uint8Array> => {
  const body: IncomingBody = { pieces: [], ended: false, error: null, wake: null };
  _incoming.set(sid, body);
  return new ReadableStream({
    type: "bytes", expectedLength,
    async pull(controller) {
      if (body.pieces.length === 0 && !body.ended) await new Promise((resolve) => { body.wake = resolve; });
      if (body.pieces.length > 0) {
        const piece = body.pieces.shift() as Uint8Array<ArrayBuffer>, bytes = piece.length;
        controller.enqueue(piece);
        if (!body.ended) _send({ t: "credit", sid, bytes });
      } else if (body.error !== null) {
        controller.error(new TypeError(body.error));
      } else {
        _closeBytes(controller);
      }
    },
    cancel(reason) {
      if (!_incoming.delete(sid)) return;
      body.ended = true;
      body.wake?.();
      let text;
      try { text = _encode(reason); } catch { /* The other end can still stop. */ }
      _send({ t: "cancel", sid, reason: text && text.length <= 4096 ? text : undefined });
    },
  }, { highWaterMark: 0 });
};
const _received = ({ sid }: FrameHead, payload: string): void => {
  const body = _incoming.get(sid as number);
  if (!body) { _tcpHandleData(sid as number, payload); return; }
  body.pieces.push(Uint8Array.fromBase64(payload));
  body.wake?.();
};
const _ended = ({ sid, error }: FrameHead): void => {
  const body = _incoming.get(sid as number);
  if (!body) { _tcpHandleEnd(sid as number, error as string | null ?? null); return; }
  _incoming.delete(sid as number);
  body.ended = true;
  body.error = error as string | null ?? null;
  body.wake?.();
};

// The body a head announces: null, bytes, or a stream.
const _bodyOf = (head: FrameHead, payload: string): Uint8Array | ReadableStream | null =>
  head.body === true ? Uint8Array.fromBase64(payload) : typeof head.body === "number" ? _receive(head.body, typeof head.bodyLength === "number" ? head.bodyLength : undefined) : null;

// Encoded values: text in the payload, or a stream when it is too long for one frame.
const _MAX_TEXT = 33554432;
const _sendText = (head: FrameHead, text: string): void => {
  if (text.length <= _INLINE / 4) return _send(head, text);
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > _MAX_TEXT) throw new RangeError("The value is too large: 32 MiB is the most");
  _sendBody(head, bytes);
};
const _textOf = async (head: FrameHead, payload: string): Promise<string> => {
  if (head.body === undefined) return payload;
  return new TextDecoder().decode(await _collect(_bodyOf(head, payload), _MAX_TEXT));
};

// Reads a body to its end: null, bytes, or a stream of bytes.
const _collect = async (body: Uint8Array | ArrayBuffer | ArrayBufferView | ReadableStream | Iterable<unknown> | null, limit: number): Promise<Uint8Array> => {
  if (body === null) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return _view(body);
  // Fill a single buffer for known sizes. The hint is untrusted and may be wrong.
  const hint = body instanceof ReadableStream ? _expectedLength(body) : undefined;
  const buffer = hint && hint <= Math.min(limit, 32 * 1024 * 1024) ? new Uint8Array(hint) : null;
  const pieces: Uint8Array[] = [];
  let length = 0;
  for await (const piece of body) {
    const view = _wireBytes(piece);
    if (length + view.length > limit) throw new RangeError("The body is too large");
    if (buffer && length + view.length <= buffer.length) buffer.set(view, length);
    else {
      if (buffer && !pieces.length) pieces.push(buffer.subarray(0, length));
      pieces.push(view.slice());
    }
    length += view.length;
  }
  if (buffer && !pieces.length) return length === buffer.length ? buffer : buffer.slice(0, length);
  return pieces.length === 1 ? pieces[0] : _join(pieces);
};

const _failure = (e: unknown): { name: string; message: string } =>
  e instanceof Error ? { name: String(e.name), message: String(e.message) } : { name: "Error", message: String(e) };


// A handler may throw a cloneable object with fields of its own.
const _handlerFailure = (e: unknown): RemoteFailure => {
  if (e instanceof DOMException) return { ..._failure(e), dom: true };
  if (e !== null && typeof e === "object" && !(e instanceof Error)) {
    try { return { name: "Error", message: "Uncaught exception", value: _encode(e) }; }
    catch { /* Fall back to the error text. */ }
  }
  return _failure(e);
};
