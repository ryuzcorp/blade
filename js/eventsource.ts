// An EventSource is owned by the invocation that opened it. It may supply a
// response stream or waitUntil work, but never keeps the invocation alive itself.
// One event buffers at most 16 MiB of text, which is 32 MiB on the heap.
// A longer line or event closes the source instead of growing without bound.
const _sourceLimit = 16777216;
const _releaseSources = async (event: EventState, sources: Set<() => void>): Promise<void> => {
  // A constructor in the synchronous part of a handler runs before _handle
  // has assigned its promise.
  await Promise.resolve();
  try {
    await event.handler;
    await event.responseBody;
    for (const work of event.waiting ?? []) await work;
  } finally {
    for (const close of sources) close();
    event.sources = undefined;
  }
};

const _sourceStream = Symbol();
class EventSource extends EventTarget {
  declare static readonly CONNECTING: 0;
  declare static readonly OPEN: 1;
  declare static readonly CLOSED: 2;
  #state = 0;
  #url: string;
  #controller = new AbortController();
  #reader?: ReadableStreamDefaultReader;
  #timer?: number;
  #retry = 3000;
  #lastId = "";
  #release: () => void;

  constructor(...[url, init]: [string, { withCredentials?: boolean }?] | [typeof _sourceStream, ReadableStream]) {
    super();
    const event = _event();
    if (url === _sourceStream) {
      this.#url = "";
      if (event) this.#reader = init.getReader();
      this.#state = 1;
    } else {
      _checkConstructorInit("EventSource", arguments.length, init, "EventSourceInit");
      if (init?.withCredentials) throw new DOMException("The init.withCredentials option is not supported. It must be false or undefined.", "NotSupportedError");
      try { this.#url = new URL(url).href; }
      catch { throw new DOMException("Cannot open an EventSource to '" + url + "'. The URL is invalid.", "SyntaxError"); }
    }
    if (!event) throw new Error("Cannot open an EventSource outside an invocation.");
    if (!event.sources) _releaseSources(event, event.sources = new Set()).catch(_listenerFailed);
    const sources = event.sources;
    const close = () => this.#close();
    sources.add(close);
    this.#release = () => sources.delete(close);
    this.#connect().catch(_listenerFailed);
  }
  static from(...[stream]: [ReadableStream]): EventSource {
    if (!(stream instanceof ReadableStream)) {
      throw new TypeError("Failed to execute 'from' on 'EventSource': parameter 1 is not of type 'JsReadableStream'.");
    }
    if (stream.locked) throw new TypeError("This ReadableStream is locked.");
    return new EventSource(_sourceStream, stream);
  }
  get url(): string { return this.#url; }
  get withCredentials(): boolean { return false; }
  get readyState(): number { return this.#state; }
  get onopen(): unknown { return _readHandler(this, "open"); }
  set onopen(value: unknown) { _writeHandler(this, "open", value); }
  get onmessage(): unknown { return _readHandler(this, "message"); }
  set onmessage(value: unknown) { _writeHandler(this, "message", value); }
  get onerror(): unknown { return _readHandler(this, "error"); }
  set onerror(value: unknown) { _writeHandler(this, "error", value); }
  close(): void { this.#close(); }
  #emit(event: Event): void {
    Object.defineProperty(event, "isTrusted", { value: true });
    this.dispatchEvent(event);
  }
  #close(): void {
    if (this.#state === 2) return;
    this.#state = 2;
    this.#release();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#controller.abort();
    this.#reader?.cancel().catch(() => {});
  }

  async #connect(): Promise<void> {
    try {
      if (this.#reader) {
        await this.#read(this.#reader, null);
        if (this.#state !== 2) {
          this.#close();
          this.#emit(new _ErrorEvent("error"));
        }
        return;
      }
      const headers = new Headers({ accept: "text/event-stream", "cache-control": "no-cache" });
      if (this.#lastId) headers.set("Last-Event-ID", this.#lastId);
      const start = new URL(this.#url);
      // Redirects are followed by hand so the stream's position stays on its
      // own origin: a cross-origin target gets the request without it.
      let target: string | URL = this.#url;
      let response = await fetch(target, { headers, signal: this.#controller.signal, redirect: "manual" });
      for (let hops = 0; hops < 20; hops++) {
        const to = response.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(response.status) || !to) break;
        target = new URL(to, String(target));
        if (target.origin !== start.origin) headers.delete("Last-Event-ID");
        await response.body?.cancel().catch(() => {});
        response = await fetch(target, { headers, signal: this.#controller.signal, redirect: "manual" });
      }
      const body = response.body;
      const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      if (this.#state === 2 || response.status !== 200 || mime !== "text/event-stream") {
        body?.cancel().catch(() => {});
        if (this.#state !== 2) {
          this.#close();
          this.#emit(new _ErrorEvent("error"));
        }
        return;
      }
      this.#state = 1;
      this.#reader = body?.getReader();
      this.#emit(new Event("open"));
      if (this.#reader) await this.#read(this.#reader, new URL(response.url || this.#url).origin);
    } catch (error) {
      if (this.#controller.signal.aborted) return;
      if (!this.#url || error instanceof Error && /--allow-fetch|Too many subrequests|fetch needs an http/.test(error.message)) {
        this.#close();
        this.#emit(new _ErrorEvent("error", { error, message: error instanceof Error ? error.message : "" }));
        return;
      }
    } finally {
      this.#reader?.releaseLock();
      this.#reader = undefined;
    }
    if (this.#controller.signal.aborted) return;
    this.#state = 0;
    this.#emit(new _ErrorEvent("error"));
    if (!this.#controller.signal.aborted) this.#timer = setTimeout(() => this.#connect().catch(_listenerFailed), this.#retry);
  }

  #fail(message: string): void {
    this.#close();
    this.#emit(new _ErrorEvent("error", { message }));
  }

  async #read(reader: ReadableStreamDefaultReader, origin: string | null): Promise<void> {
    const decoder = new TextDecoder();
    let cr = false, type = "", id = this.#lastId;
    // An unfinished line stays in pieces: joining on every chunk would copy
    // the whole line again for each piece.
    let parts: string[] = [];
    let lineLen = 0;
    let data: string[] = [];
    let size = 0;
    // A CR ends the line immediately. The optional LF can arrive in the next chunk.
    // consume answers whether the buffered event still fits the limit.
    const consume = (text: string): boolean => {
      if (!text) {
        this.#lastId = id;
        if (data.length) {
          const event = new _MessageEvent(type || "message", { data: data.join("\n"), origin, lastEventId: id });
          if (origin === null) Object.defineProperty(event, "origin", { value: null });
          this.#emit(event);
        }
        data = [];
        size = 0;
        type = "";
        return true;
      }
      const colon = text.indexOf(":");
      const field = colon < 0 ? text : text.slice(0, colon);
      const value = colon < 0 ? "" : text.slice(colon + (text[colon + 1] === " " ? 2 : 1));
      if (field === "data") {
        data.push(value);
        size += value.length;
        if (size > _sourceLimit) {
          this.#fail("The event stream is too large: 16 MiB is the most");
          return false;
        }
      }
      else if (field === "event") type = value;
      else if (field === "id" && !value.includes("\0")) id = value;
      else if (field === "retry" && /^[0-9]+$/.test(value)) this.#retry = Math.min(Number(value), 2147483647);
      return true;
    };
    while (this.#state === 1) {
      const { done, value } = await reader.read();
      if (done || this.#state !== 1) return;
      const chunk = decoder.decode(_wireBytes(value), { stream: true });
      let start = 0;
      let pos = 0;
      while (pos < chunk.length) {
        // The native scan, not one character at a time: an overlong line
        // must reach the limit quickly, not burn the turn first.
        const feed = chunk.indexOf("\n", pos);
        const stop = chunk.indexOf("\r", pos);
        const end = stop >= 0 && (feed < 0 || stop < feed) ? stop : feed;
        if (end < 0) break;
        const isCR = end === stop;
        if (!(cr && !isCR)) {
          const text = lineLen === 0 ? chunk.slice(start, end) : parts.join("") + chunk.slice(start, end);
          parts = [];
          lineLen = 0;
          if (!consume(text)) return;
        }
        if (this.#state !== 1) return;
        cr = isCR;
        start = pos = end + 1;
      }
      const tail = chunk.slice(start);
      if (tail) {
        parts.push(tail);
        lineLen += tail.length;
        if (lineLen + size > _sourceLimit) {
          this.#fail("The event stream is too large: 16 MiB is the most");
          return;
        }
      }
    }
  }
}
_bindingClass(EventSource);
_bindingMethods(EventSource);
for (const [name, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSED: 2 })) {
  const descriptor = _recordField(value);
  Object.defineProperty(EventSource, name, descriptor);
  Object.defineProperty(EventSource.prototype, name, descriptor);
}
