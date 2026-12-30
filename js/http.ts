// Request, Response, Body and fetch.

const _NULL_BODY: number[] = [101, 204, 205, 304];
const _REDIRECT_STATUSES: number[] = [301, 302, 303, 307, 308];
const _ALLOWED_METHODS = new Set([
  "GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "TRACE",
  "PROPFIND", "PROPPATCH", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK",
  "CHECKOUT", "MERGE", "REPORT", "SUBSCRIBE", "UNSUBSCRIBE", "NOTIFY",
  "PURGE", "MKACTIVITY", "MKCALENDAR", "SEARCH", "BIND", "REBIND", "UNBIND",
  "ACL", "SOURCE",
]);
const _BODY_USED_MSG = "Body has already been used. It can only be used once. Use tee() first if you need to read it twice.";
const _DISTURBED_MSG = "This ReadableStream is disturbed (has already been read from), and cannot be used as a body.";
const _STREAM_LOCKED_MSG = "This ReadableStream is currently locked to a reader,";
const _REDIRECT_ERR_MSG = 'Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.';
const _INTEGRITY_ERR_MSG = "Subrequest integrity checking is not implemented. The integrity option must be either undefined or an empty string.";
const _IMMUTABLE_HEADERS_MSG = "Can't modify immutable headers.";

/// What `new Request` and `new Response` take besides the body.
interface RequestInit {
  body?: unknown;
  headers?: HeadersInit | null;
  method?: unknown;
  redirect?: unknown;
  signal?: unknown;
  cache?: unknown;
  integrity?: unknown;
  keepalive?: unknown;
  cf?: unknown;
}
interface ResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInit | null;
  webSocket?: unknown;
  encodeBody?: string;
  cf?: unknown;
}

type BodyData = string | Uint8Array | ReadableStream | null;
interface BodyState {
  used: boolean;
  data: BodyData;
  forceStream: boolean;
}
const _bodyStates = new WeakMap<Body, BodyState>();

const _isIterableBody = (v: unknown): boolean =>
  v !== null && typeof v === "object" && (
    typeof (v as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function" ||
    typeof (v as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function"
  );

// Cancelling a body waits for cleanup even when a synchronous iterator returns a promise.
const _iterableBody = (source: Iterable<unknown> | AsyncIterable<unknown>): ReadableStream => {
  if (Symbol.asyncIterator in source) return ReadableStream.from(source);
  const iterator = source[Symbol.iterator]();
  return new ReadableStream({
    async pull(controller) {
      const step = iterator.next();
      if (step === null || typeof step !== "object") throw new TypeError("Iterator result is not an object");
      if (step.done) controller.close();
      else (controller as ReadableStreamDefaultController).enqueue(await step.value);
    },
    async cancel(reason) { await iterator.return?.(reason); },
  }, { highWaterMark: 0 });
};

const _isZeroLengthBody = (body: unknown): boolean => {
  if (typeof body === "string") return body.length === 0;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength === 0;
  if (body instanceof Blob) return body.size === 0;
  if (body instanceof URLSearchParams) return body.toString().length === 0;
  return false;
};

const _refuseChange = (): never => { throw new TypeError(_IMMUTABLE_HEADERS_MSG); };
// Between immutable headers and Headers.prototype, so that freezing them adds nothing to the object.
const _frozenHeaders = Object.create(Headers.prototype, Object.fromEntries(
  ["set", "append", "delete"].map((name) => [name, { value: _refuseChange, configurable: true, writable: true }]),
));
const _freezeHeaders = (headers: Headers): Headers => Object.setPrototypeOf(headers, _frozenHeaders);

const _blobContentType = (raw: string): string => {
  if (raw === "") return "";
  const parts = raw.split(";");
  let out = parts[0].trim().toLowerCase();
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i].trim();
    if (part === "") continue;
    const eq = part.indexOf("=");
    const name = eq === -1 ? part.toLowerCase() : part.slice(0, eq).trim().toLowerCase();
    const rest = eq === -1 ? "" : "=" + part.slice(eq + 1);
    out += (i === 1 || name === "charset" ? ";" : "; ") + name + rest;
  }
  return out;
};

const _initBody = (target: Body, body: unknown, headers: Headers, forceStream: boolean): BodyState => {
  const state: BodyState = { used: false, data: null, forceStream };
  _bodyStates.set(target, state);
  if (body === null || body === undefined) return state;
  let type: string | null = null;
  if (typeof body === "string") { state.data = body; type = "text/plain;charset=UTF-8"; }
  else if (body instanceof ReadableStream) {
    if (_disturbed(body)) throw new TypeError(_DISTURBED_MSG);
    if (body.locked) throw new TypeError("This ReadableStream is locked to a reader, and cannot be used as a body.");
    state.data = body;
  }
  else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = _view(body);
    state.data = target instanceof _FetchRequest && bytes.length > _INLINE ? bytes : bytes.slice();
  }
  else if (body instanceof Blob) { state.data = _blobBytes(body); type = body.type || null; }
  else if (body instanceof FormData) [state.data, type] = _encodeForm(body);
  else if (body instanceof URLSearchParams) { state.data = body.toString(); type = "application/x-www-form-urlencoded;charset=UTF-8"; }
  else if (_isIterableBody(body)) { state.data = _iterableBody(body as Iterable<unknown> | AsyncIterable<unknown>); }
  else { state.data = String(body); type = "text/plain;charset=UTF-8"; }
  if (type !== null && !headers.has("content-type")) headers.set("content-type", type);
  return state;
};

const _bodyStateOf = (target: Body): BodyState => {
  const state = _bodyStates.get(target);
  if (state === undefined) throw new TypeError("Illegal invocation");
  return state;
};

const _takeBody = (target: Body): BodyData => {
  const state = _bodyStateOf(target);
  if (state.used || (state.data instanceof ReadableStream && _disturbed(state.data))) {
    throw new TypeError(_BODY_USED_MSG);
  }
  if (state.data instanceof ReadableStream && state.data.locked) {
    throw new TypeError(_STREAM_LOCKED_MSG);
  }
  state.used = state.data !== null || state.forceStream;
  return state.data;
};

const _splitBody = (target: Body): BodyData => {
  const state = _bodyStateOf(target);
  if (state.used || (state.data instanceof ReadableStream && (_disturbed(state.data) || state.data.locked))) {
    throw new TypeError(_STREAM_LOCKED_MSG);
  }
  if (!(state.data instanceof ReadableStream)) return state.data;
  // Cancelling one body must not wait for the other clone to be consumed.
  const [mine, copy] = _teeBody(state.data);
  state.data = mine;
  return copy;
};

class Body {
  declare [Symbol.toStringTag]: string;
  constructor() {
    if (new.target === Body) throw new TypeError("Illegal constructor");
  }
  get bodyUsed(): boolean {
    const state = _bodyStateOf(this);
    return state.used || (state.data instanceof ReadableStream && _disturbed(state.data));
  }
  get body(): ReadableStream | null {
    const state = _bodyStateOf(this);
    if (state.data instanceof ReadableStream) return state.data;
    if (state.data === null) {
      if (!state.forceStream) return null;
      state.data = _bytesStream(new Uint8Array(0));
      return state.data;
    }
    // A blob's bytes stay the blob's.
    state.data = _bytesStream(_utf8(state.data).slice());
    return state.data;
  }
  async bytes(): Promise<Uint8Array> {
    const data = _takeBody(this);
    if (data instanceof Uint8Array) return data.slice();
    return typeof data === "string" ? _utf8(data) : _collect(data, Infinity);
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.bytes();
    // Give the caller ownership without keeping the backing store on the completed read.
    return bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.length === bytes.buffer.byteLength
      ? bytes.buffer.transfer() : bytes.slice().buffer;
  }
  async text(): Promise<string> {
    const state = _bodyStateOf(this);
    if (!state.used && typeof state.data === "string") return _takeBody(this) as string;
    return new TextDecoder().decode(await this.bytes());
  }
  textStream(): ReadableStream<string> {
    const data = _takeBody(this);
    const stream = data instanceof ReadableStream ? data : _bytesStream(data === null ? new Uint8Array() : _utf8(data).slice());
    return stream.pipeThrough(new TextDecoderStream());
  }
  async json<T = unknown>(): Promise<T> { return JSON.parse(await this.text()); }
  async blob(): Promise<Blob> {
    const bytes = await this.bytes();
    const raw = (this as unknown as Request).headers.get("content-type") ?? "";
    return _blobOf(bytes, _blobContentType(raw));
  }
  async formData(): Promise<FormData> {
    return _parseForm((this as unknown as Request).headers.get("content-type") ?? "", await this.bytes());
  }
}

_bindingClass(Body);
Object.defineProperty(Blob.prototype, "textStream", {
  configurable: true, enumerable: true, writable: true,
  value(this: Blob) { return this.stream().pipeThrough(new TextDecoderStream()); },
});

interface RequestState {
  url: string;
  method: string;
  headers: Headers;
  redirect: string;
  /// Null until someone asks for it: nothing but the program could abort it.
  signal: AbortSignal | null;
  integrity: string;
  keepalive: boolean;
  fetcher: null;
  cf: unknown;
  cache: string | undefined;
}
const _reqStates = new WeakMap<Request, RequestState>();
const _reqStateOf = (req: Request): RequestState => {
  const s = _reqStates.get(req);
  if (s === undefined) throw new TypeError("Illegal invocation");
  return s;
};

const _validateMethod = (raw: unknown): string => {
  if (raw === "GET" || raw === "POST") return raw;
  const rawStr = String(raw);
  const upper = rawStr.toUpperCase();
  if (_ALLOWED_METHODS.has(upper)) return upper;
  if (upper === "CONNECT" || upper === "TRACK" || upper === "M-SEARCH" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(rawStr)) {
    throw new TypeError("Invalid HTTP method string: " + rawStr);
  }
  return rawStr;
};

// A single inclusive range, an unsatisfiable one, or a header to ignore.
const _byteRange = (value: string, size: number): [number, number] | "unsatisfiable" | null => {
  const range = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!range || !(range[1] || range[2])) return null;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  return start > end ? "unsatisfiable" : [start, end];
};

const _absoluteUrl = (raw: string): string => {
  try { return new URL(raw).href; } catch { throw new TypeError("Invalid URL: " + raw); }
};

const _validateRedirect = (raw: unknown): string => {
  const s = String(raw);
  const lower = s.toLowerCase();
  if (lower === "follow" || lower === "manual") return lower;
  if (_compatibilityFlags.fetch_redirect_error) {
    if (s === "error") return s;
    throw new TypeError('Invalid redirect value, must be one of "follow", "manual", or "error".');
  }
  throw new TypeError(_REDIRECT_ERR_MSG);
};

// Marker for constructing an incoming Request without exposing options to user code.
let _incomingMarker: "none" | "bare" | "framed" = "none";

class Request extends Body {
  declare [Symbol.toStringTag]: string;
  constructor(input: string | Request | URL, init?: RequestInit) {
    if (!arguments.length) throw new TypeError("Failed to construct 'Request': constructor parameter 1 is not of type 'Request or string'.");
    const incomingKind = _incomingMarker;
    const incoming = incomingKind !== "none";
    const incomingFramed = incomingKind === "framed";
    _incomingMarker = "none";
    const from = input instanceof Request ? input : null;
    const initReq = init instanceof Request ? init : null;
    const hasInit = init !== undefined && init !== null;
    const o: RequestInit = hasInit ? init : {};
    const urlStr = from ? from.url : _absoluteUrl(String(input));
    // Read init fields once: an init object may be a Request or carry getters.
    const rawMethod = hasInit ? o.method : undefined;
    const rawHeaders = hasInit ? o.headers : undefined;
    const rawBody = hasInit ? (initReq !== null ? undefined : o.body) : undefined;
    const rawRedirect = hasInit ? o.redirect : undefined;
    const rawSignal = hasInit ? o.signal : undefined;
    const rawCache = hasInit ? o.cache : undefined;
    const rawIntegrity = hasInit ? o.integrity : undefined;
    const rawKeepalive = hasInit ? o.keepalive : undefined;
    const rawCf = hasInit ? o.cf : undefined;

    const method = _validateMethod(rawMethod !== undefined ? rawMethod : from ? from.method : "GET");
    const redirect = rawRedirect !== undefined ? _validateRedirect(rawRedirect) : from ? from.redirect : incoming ? "manual" : "follow";

    let cache: string | undefined = from ? _reqStateOf(from).cache : undefined;
    if (rawCache !== undefined) {
      const c = String(rawCache);
      if (c !== "no-store" && c !== "no-cache") throw new TypeError("Unsupported cache mode: " + c);
      cache = c;
    }

    if (rawIntegrity !== undefined && String(rawIntegrity) !== "") {
      throw new TypeError(_INTEGRITY_ERR_MSG);
    }
    const integrity = "";

    let signal: AbortSignal | null;
    if (rawSignal !== undefined && rawSignal !== null) {
      if (!(rawSignal instanceof AbortSignal)) {
        throw new TypeError("Incorrect type for the 'signal' field on 'RequestInitializerDict': the provided value is not of type 'AbortSignal'.");
      }
      signal = rawSignal;
    } else {
      signal = from ? _reqStateOf(from).signal : null;
    }

    const keepalive = rawKeepalive !== undefined ? Boolean(rawKeepalive) : from ? _reqStateOf(from).keepalive : false;
    const cf = rawCf !== undefined ? rawCf : from ? _reqStateOf(from).cf : incoming ? {} : undefined;

    const bodySource = rawBody === undefined ? initReq ?? from : null;
    const hasOwnBody = initReq === null && rawBody !== undefined;
    if (hasOwnBody && rawBody !== null && (method === "GET" || method === "HEAD")) {
      throw new TypeError("Request with a GET or HEAD method cannot have a body.");
    }
    if (!hasOwnBody && bodySource !== null) {
      const fs = _bodyStateOf(bodySource);
      if (fs.used || (fs.data instanceof ReadableStream && _disturbed(fs.data))) {
        throw new TypeError(initReq ? _DISTURBED_MSG : "Cannot reconstruct a Request with a used body.");
      }
      if (fs.data instanceof ReadableStream && fs.data.locked) {
        throw new TypeError(initReq ? "This ReadableStream is currently locked to a reader." : "The ReadableStream has been locked to a reader.");
      }
      if (fs.data !== null && !fs.forceStream && (method === "GET" || method === "HEAD")) {
        throw new TypeError("Request with a GET or HEAD method cannot have a body.");
      }
    }

    const headers = new Headers(rawHeaders !== undefined ? rawHeaders ?? undefined : from?.headers);
    super();
    // A Request used as an init dictionary lends its live stream. Reading either owner disturbs both.
    const bodyData = hasOwnBody ? rawBody : initReq ? initReq.body : from ? _takeBody(from) : null;
    const forceStream = incomingFramed || (!hasOwnBody && bodySource !== null && _bodyStateOf(bodySource).forceStream);
    _initBody(this, bodyData, headers, forceStream);
    if (incoming) _freezeHeaders(headers);
    _reqStates.set(this, { url: urlStr, method, headers, redirect, signal, integrity, keepalive, fetcher: null, cf, cache });
  }
  get url(): string { return _reqStateOf(this).url; }
  get method(): string { return _reqStateOf(this).method; }
  get headers(): Headers { return _reqStateOf(this).headers; }
  set headers(_: never) { throw new TypeError("Cannot assign to read only property 'headers' of object '#<Request>'"); }
  get redirect(): string { return _reqStateOf(this).redirect; }
  get signal(): AbortSignal { return _reqStateOf(this).signal ??= new AbortController().signal; }
  get integrity(): string { return _reqStateOf(this).integrity; }
  get keepalive(): boolean { return _reqStateOf(this).keepalive; }
  get fetcher(): null { return _reqStateOf(this).fetcher; }
  get cf(): unknown { return _reqStateOf(this).cf; }
  get cache(): string | undefined { return _reqStateOf(this).cache; }
  clone(): Request {
    const s = _reqStateOf(this);
    const bs = _bodyStateOf(this);
    const split = _splitBody(this);
    const req = new Request(s.url, {
      method: s.method, headers: s.headers, redirect: s.redirect, signal: s.signal,
      cache: s.cache, keepalive: s.keepalive, cf: s.cf,
      body: bs.forceStream ? undefined : split ?? undefined,
    });
    if (bs.forceStream) {
      const rbs = _bodyStateOf(req);
      rbs.data = split;
      rbs.forceStream = true;
    }
    return req;
  }
}
_bindingClass(Request);

// A private request made and dispatched in one synchronous call can take its snapshot in the cell.
class _FetchRequest extends Request {}
const _fetchRequest = (input: string | Request | URL, init?: RequestInit): Request =>
  input instanceof Request && init === undefined ? input : new _FetchRequest(input, init);

interface ResponseState {
  length?: number;
  status: number;
  statusText: string;
  headers: Headers;
  webSocket: unknown;
  cf: unknown;
  url: string;
  redirected: boolean;
  type: "default" | "error" | "basic";
  encoded: boolean;
}
const _resStates = new WeakMap<Response, ResponseState>();
const _resStateOf = (res: Response): ResponseState => {
  const s = _resStates.get(res);
  if (s === undefined) throw new TypeError("Illegal invocation");
  return s;
};

// A response can replay a record containing field names that HTTP cannot carry.
// Ignore those names without losing the other fields or weakening Headers validation.
const _responseHeaders = (init?: HeadersInit | null): Headers => {
  try { return new Headers(init as HeadersInit); } catch (e) {
    if (!init || typeof init !== "object" || Symbol.iterator in init) throw e;
    return new Headers(Object.entries(init).filter(([name]) => name !== "" && !/[^\x00-\x7f]/.test(name)));
  }
};

class Response extends Body {
  declare [Symbol.toStringTag]: string;
  constructor(body?: unknown, init?: ResponseInit) {
    const o: ResponseInit = init ?? {};
    const status = o.status === undefined ? 200 : Math.trunc(Number(o.status));
    const statusText = o.statusText === undefined ? "" : String(o.statusText);
    const webSocket = o.webSocket ?? null;
    const upgrade = status === 101 && webSocket !== null;
    if (!upgrade && !(Number.isFinite(status) && status >= 200 && status <= 599)) {
      throw new RangeError("Responses may only be constructed with status codes in the range 200 to 599, inclusive.");
    }
    if (statusText !== "" && /[\r\n]/.test(statusText)) throw new TypeError("Invalid statusText");
    const encode = init instanceof Response ? (_resStateOf(init).encoded ? "manual" : "automatic") : o.encodeBody ?? "automatic";
    if (encode !== "automatic" && encode !== "manual") throw new TypeError(`encodeBody: unexpected value: ${encode}`);
    const nullStatus = _NULL_BODY.includes(status);
    let actualBody = body;
    if (nullStatus && body !== null && body !== undefined) {
      if (_isZeroLengthBody(body)) actualBody = null;
      else throw new TypeError("Response with null body status (101, 204, 205, or 304) cannot have a body.");
    }
    const headers = o.headers === undefined ? new Headers() : _responseHeaders(o.headers);
    super();
    _initBody(this, actualBody, headers, false);
    _resStates.set(this, {
      status, statusText, headers, webSocket, cf: o.cf,
      url: "", redirected: false, type: "default", encoded: encode === "manual",
    });
  }
  get status(): number { return _resStateOf(this).status; }
  get statusText(): string { return _resStateOf(this).statusText; }
  get headers(): Headers { return _resStateOf(this).headers; }
  get webSocket(): unknown { return _resStateOf(this).webSocket; }
  get url(): string { return _resStateOf(this).url; }
  get redirected(): boolean { return _resStateOf(this).redirected; }
  get type(): "default" | "error" | "basic" { return _resStateOf(this).type; }
  get cf(): unknown { return _resStateOf(this).cf; }
  get ok(): boolean { const st = _resStateOf(this).status; return st >= 200 && st < 300; }
  clone(): Response {
    const s = _resStateOf(this);
    const copy = new Response(_splitBody(this), {
      status: s.status, statusText: s.statusText, headers: s.headers, cf: s.cf,
      encodeBody: s.encoded ? "manual" : "automatic",
    });
    const state = _resStateOf(copy);
    state.length = s.length;
    state.redirected = s.redirected;
    state.url = s.url;
    return copy;
  }
  static json(data: unknown, init?: ResponseInit): Response {
    const headers = new Headers(init?.headers as HeadersInit);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    const serialized = JSON.stringify(data);
    return new Response(serialized === undefined ? null : serialized, { ...init, headers });
  }
  static redirect(url: unknown, status?: unknown): Response {
    const rawUrl = String(url);
    let parsed: string;
    try { parsed = new URL(rawUrl).href; }
    catch { throw new TypeError("Unable to parse URL: " + rawUrl); }
    const st = status === undefined ? 302 : Math.trunc(Number(status));
    if (!_REDIRECT_STATUSES.includes(st)) {
      throw new RangeError(`${status} is not a redirect status code. It must be one of: 301, 302, 303, 307, or 308.`);
    }
    const headers = new Headers({ location: parsed });
    const response = new Response(null, { status: st, headers });
    _freezeHeaders(response.headers);
    return response;
  }
  static error(): Response {
    const response = new Response(null);
    const s = _resStateOf(response);
    s.status = 0;
    s.type = "error";
    return response;
  }
}
_bindingClass(Response);
_bindingMethods(Response);

const _REDIRECT_ERROR = 'Received a redirect response with redirect mode set to "error".';
const _BAD_LOCATION = "Invalid Location header; unable to follow redirect.";
const _STREAM_REDIRECT = "A request with a one-time-use body (it was initialized from a stream, not a buffer) encountered a redirect requiring the body to be retransmitted. To avoid this error in the future, construct this request from a buffer-like body initializer.";

type FetchService = ServiceOptions | { certificateId: string } | { kind: "mail-webhook" } | { kind: "ai"; model: string } | { kind: "federated"; binding: string };
const _fetch = (to: ObjectAddress | string, request: Request, service?: FetchService): Promise<Response> =>
  _afterInput(_fetchThrough(to, request, service));

const _fetchThrough = async (to: ObjectAddress | string, request: Request, service?: FetchService): Promise<Response> => {
  const s = _reqStateOf(request);
  if (request.bodyUsed) throw new TypeError("Cannot reconstruct a Request with a used body.");
  const body = _takeBody(request);
  if (request instanceof _FetchRequest && body instanceof Uint8Array && body.length > _INLINE) {
    s.signal?.throwIfAborted();
    const id = ++_lastId;
    if (!__blade_upload(body, id)) return _fetchHops(to, service, s, body.slice());
    try { return await _fetchHops(to, service, s, body, id); }
    finally { __blade_upload(null, id); }
  }
  return _fetchHops(to, service, s, body);
};

// Each redirect gets a fresh cursor over the same immutable bytes.
const _uploadStream = (id: number, expectedLength: number): ReadableStream<Uint8Array> => {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    type: "bytes", expectedLength,
    pull(controller) {
      const piece = Uint8Array.fromBase64(__blade_upload(null, id, offset));
      offset += piece.length;
      controller.enqueue(piece);
      if (offset === expectedLength) _closeBytes(controller);
    },
  });
};

// For service and object calls the caller follows each hop through the same binding.
// The network process owns redirects across sockets and checks the allowlist on every hop.
const _fetchHops = async (to: ObjectAddress | string, service: FetchService | undefined, s: RequestState,
                          body: BodyData, snapshot?: number): Promise<Response> => {
  const { redirect, signal } = s;
  let { url, method } = s;
  let headers = [...s.headers];
  const visited: string[] = [];
  for (;;) {
    signal?.throwIfAborted();
    const sent = _call((id) => {
      const head: FrameHead = { t: "req", id, to, kind: "http", url, method, redirect, headers, ...service };
      if (to !== "net") head.cf = s.cf;
      _sendBody(head, snapshot !== undefined && body instanceof Uint8Array ? _uploadStream(snapshot, body.length) : body, signal);
    }, to);
    let answer: FrameAnswer;
    try {
      answer = await (signal === null ? sent : _unlessAborted(signal, sent));
    } catch (e) {
      if (to === "net" && e instanceof Error && !signal?.aborted) _networkFailure(e);
      throw e;
    }
    const response = _responseOf(answer.head, answer.payload);
    if (to === "net") return response;
    const state = _resStateOf(response);
    state.url = url;
    state.redirected = visited.length !== 0;
    if (redirect === "manual" || !_REDIRECT_STATUSES.includes(state.status)) return response;
    const location = state.headers.get("location");
    if (redirect !== "error" && location === null) return response;
    const unused = _bodyStateOf(response).data;
    if (unused instanceof ReadableStream) unused.cancel().catch(() => {});
    if (redirect === "error") throw new TypeError(_REDIRECT_ERROR);
    let next: URL;
    try { (next = new URL(location ?? "", url)).hash = ""; } catch { throw new TypeError(_BAD_LOCATION); }
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new TypeError(_BAD_LOCATION);
    if (visited.length === 20) throw new TypeError("Too many redirects." + [...visited, url].join(", "));
    if (body instanceof ReadableStream && state.status !== 303) throw new TypeError(_STREAM_REDIRECT);
    if (state.status === 303 && method !== "HEAD" || (state.status === 301 || state.status === 302) && method === "POST") {
      method = "GET";
      body = null;
    }
    if (next.origin !== new URL(url).origin) headers = headers.filter(([name]) => name !== "authorization");
    visited.push(url);
    url = next.href;
  }
};

const _networkFailure = (error: Error): void => {
  const why = error.message.slice("fetch failed: ".length);
  if (why === _REDIRECT_ERROR) throw new TypeError(_REDIRECT_ERROR);
  if (why === "the redirect goes nowhere") throw new TypeError(_BAD_LOCATION);
  if (why === "the connection broke" || why === "the body is shorter than Content-Length") throw new Error("Network connection lost.");
  const typed = !!_compatibilityFlags.fetch_invalid_response_type_error;
  if (why === "invalid HTTP header" || why === "invalid HTTP status-code") {
    const message = `Server returned invalid HTTP response: The headers sent by the server are not valid. (client error (SendRequest): ${why} parsed)`;
    throw typed ? new TypeError(message) : new Error(message);
  }
  if (typed && why.startsWith("no public address for ")) {
    throw new TypeError("Network connection failed: failed to lookup address information: Name or service not known");
  }
};
const _unlessAborted = async (signal: AbortSignal, sent: Promise<FrameAnswer>): Promise<FrameAnswer> => {
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort);
  try {
    return await Promise.race([sent, aborted.promise]) as FrameAnswer;
  } catch (e) {
    // An answer after the abort has nobody to read its body.
    if (signal.aborted) sent.then(({ head, payload }) => (_bodyOf(head, payload) as ReadableStream | null)?.cancel?.(), () => {});
    throw e;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};
const _responseOf = (head: FrameHead, payload: string): Response => {
  const ws = typeof head.ws === "string"
    ? (head.ws.startsWith("net/") ? _outboundSocket(head.ws, head.url as string ?? "", head.protocol as string ?? "") : new _RemoteSocket(head.ws))
    : null;
  const response = new Response(_bodyOf(head, payload), {
    status: head.status as number, headers: head.headers as HeadersInit, webSocket: ws,
    encodeBody: head.encoded ? "manual" : "automatic",
  });
  const s = _resStateOf(response);
  if (typeof head.length === "number") s.length = head.length;
  s.url = head.url as string ?? "";
  s.redirected = head.redirected === true;
  return response;
};
// MIME serialization for data URLs. Quoted parameters can contain separators.
const _mimeToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const _dataType = (type: string): string => {
  const [essence] = type.split(";", 1);
  const parts = essence.trimEnd().split("/");
  if (parts.length !== 2 || !parts.every((part) => _mimeToken.test(part))) return "text/plain;charset=US-ASCII";
  let out = essence.trimEnd().toLowerCase();
  const names = new Set<string>();
  const parameters = /;[ \t]*([^=;]+)=(?:"((?:[^"\\]|\\.)*)"?[^;]*|([^;]*))/g;
  for (const match of type.slice(essence.length).matchAll(parameters)) {
    const name = match[1].toLowerCase();
    if (!_mimeToken.test(name) || names.has(name)) continue;
    const value = match[2] === undefined ? match[3].trimEnd() : match[2].replace(/\\(.)/g, "$1");
    if (value === "" && match[2] === undefined || /[^\t\x20-\x7e\x80-\xff]/.test(value)) continue;
    names.add(name);
    out += ";" + name + "=" + (_mimeToken.test(value) ? value : '"' + value.replace(/["\\]/g, "\\$&") + '"');
  }
  return out;
};

/// What a `data:` URL says itself.
const _fetchData = (url: string, method: string): Response => {
  const found = /^data:([^,]*),(.*)$/s.exec(url.split("#", 1)[0]);
  if (found === null) throw new TypeError("Fetch API cannot load: " + url);
  let type = found[1].trim();
  const base64 = /; *base64$/i.test(type);
  if (base64) type = type.replace(/; *base64$/i, "");
  if (type.startsWith(";")) type = "text/plain" + type;
  // Escapes stand for bytes, not for characters.
  let body: Uint8Array = _utf8(found[2].replace(/[\u0080-\uffff]+/g, encodeURIComponent));
  if (body.includes(37)) {
    body = Uint8Array.from(found[2].replace(/%([0-9a-f]{2})|[^]/gi, (one, hex?: string) => hex === undefined ? one : String.fromCharCode(parseInt(hex, 16))), (c) => c.charCodeAt(0));
  }
  if (base64) {
    try { body = Uint8Array.from(atob(String.fromCharCode(...body)), (c) => c.charCodeAt(0)); } catch { throw new TypeError("Invalid data URL"); }
  }
  const response = new Response(method === "HEAD" ? null : body, { statusText: "OK", headers: { "content-type": _dataType(type) } });
  const state = _resStateOf(response);
  state.url = url;
  state.type = "basic";
  return response;
};
const fetch = async (...[input, init]: [string | Request | URL, RequestInit?]): Promise<Response> => {
  const request = _fetchRequest(input, init);
  if (request.url.startsWith("data:")) { _chargeSubrequest(); return _afterInput(Promise.resolve(_fetchData(request.url, request.method))); }
  if (!/^https?:/.test(request.url)) throw new TypeError("fetch needs an http or https URL");
  if (_outbound === null) throw _outboundDenied();
  if (_outbound) return _outbound.fetch(request);
  return _fetch("net", request);
};

const _automaticEncoding = (headers: Headers): boolean => /^(gzip|deflate|br|zstd)$/i.test(headers.get("content-encoding")?.trim() ?? "");

// Answers an `http` request with what `handle` makes of it.
const _serveHttp = async (head: FrameHead, payload: string, handle: (request: Request) => Promise<Response> | Response): Promise<void> => {
  const body = _bodyOf(head, payload);
  const reqHeaders = new Headers(head.headers as HeadersInit);
  // A local HTTP hop has no socket to add framing. Derive it from the actual body.
  if (head.redirect !== undefined) {
    reqHeaders.delete("content-length");
    reqHeaders.delete("transfer-encoding");
    if (typeof head.bodyLength === "number") reqHeaders.set("content-length", String(head.bodyLength));
    else if (body !== null) reqHeaders.set("transfer-encoding", "chunked");
  }
  const framed = body !== null || reqHeaders.has("content-length") || reqHeaders.has("transfer-encoding");
  _incomingMarker = framed ? "framed" : "bare";
  const request = new Request(head.url as string, { method: head.method, headers: reqHeaders, cf: head.cf });
  // An incoming message can carry a framed body even on GET or HEAD.
  _bodyStateOf(request).data = body;
  try {
    const response = await handle(request);
    // A handler can return before its last nested section has run. The
    // response belongs to that event until the gate opens successfully.
    while (_rootGate.blocked) await _rootGate.blocked;
    if (!(response instanceof Response)) throw new TypeError("The handler did not return a Response");
    const rs = _resStateOf(response);
    const bs = _bodyStateOf(response);
    let headers: [string, string][] = [...rs.headers];
    // workerd compresses such a body here. Without the header it is as right, and nothing is compressed.
    if (_object === null && !rs.encoded && bs.data !== null && _automaticEncoding(rs.headers)) headers = headers.filter(([name]) => name !== "content-encoding");
    const answer: { t: string; id: unknown; status: number; headers: [string, string][]; encoded: boolean; ws?: unknown; length?: number } = { t: "res", id: head.id, status: rs.status, headers, encoded: rs.encoded };
    if (rs.length !== undefined) answer.length = rs.length;
    if (rs.webSocket !== null) answer.ws = _handOver(rs.webSocket);
    _sendBody(answer, _takeBody(response));
  } finally {
    // Nobody will read the rest of a body the handler left alone.
    if (body instanceof ReadableStream && !body.locked) body.cancel().catch(() => {});
  }
};
