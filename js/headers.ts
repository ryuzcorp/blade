// Workers header strings are UTF-8, including non-ASCII names. Keep the native
// brand and prototype, with the field list outside the engine's Latin-1 slots.
const _NativeHeaders = Headers;
const _nativeHeaderEntries = Headers.prototype.entries;
type HeaderState = { fields: Map<string, string[]>; version: number; pairs: [string, string][]; pairsVersion: number };
const _headerStates = new WeakMap<Headers, HeaderState>();
const _headerState = (headers: Headers): HeaderState => {
  let state = _headerStates.get(headers);
  if (!state) {
    const fields = new Map<string, string[]>();
    for (const [name, value] of _nativeHeaderEntries.call(headers)) {
      const values = fields.get(name) ?? [];
      values.push(value);
      fields.set(name, values);
    }
    state = { fields, version: 0, pairs: [], pairsVersion: -1 };
    _headerStates.set(headers, state);
  }
  return state;
};
const _headerList = (headers: Headers): Map<string, string[]> => _headerState(headers).fields;
const _headerTouch = (headers: Headers): void => { _headerState(headers).version++; };
const _headerName = (value: unknown): string => {
  const name = `${value}`;
  // Names stay ASCII tokens; workerd accepts wider values and names where the
  // standard wants ByteStrings, so only the separators fail here (probed live).
  if (/[\x00-\x20\x7f()<>@,;:\\"/\[\]?={}]/.test(name)) throw new TypeError("Invalid header name.");
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
};
const _headerValue = (value: unknown): string => {
  const text = `${value}`.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
  if (/[\0\r\n]/.test(text)) throw new TypeError("Invalid header value.");
  return text;
};
const _headerPairs = (headers: Headers): [string, string][] => {
  const state = _headerState(headers);
  if (state.pairsVersion !== state.version) {
    state.pairs = [...state.fields.keys()].sort().flatMap((name): [string, string][] => {
      const values = state.fields.get(name) ?? [];
      return name === "set-cookie" ? values.map((value) => [name, value]) : [[name, values.join(", ")]];
    });
    state.pairsVersion = state.version;
  }
  return state.pairs;
};
const _headerIterator = <T>(headers: Headers, project: (pair: [string, string]) => T): IteratorObject<T> => {
  // The pairs stay live across next() calls (mutation during iteration is
  // visible, per spec) but only rebuild when a mutation bumped the version.
  // Rebuilding the sorted pairs on every next() costs a host crossing per
  // element and burns isolates that iterate per request.
  let index = 0;
  return Iterator.from({
    next(): IteratorResult<T> {
      const pair = _headerPairs(headers)[index++];
      return pair === undefined ? { done: true, value: undefined } : { done: false, value: project(pair) };
    },
  });
};
const _headerArguments = (method: string, count: number, required: number): void => {
  if (count < required) throw new TypeError(`Headers.${method} requires ${required} arguments.`);
};
Object.assign(Headers.prototype, {
  append(this: Headers, name: string, value: string): void {
    _headerArguments("append", arguments.length, 2);
    const fields = _headerList(this);
    const key = _headerName(name), text = _headerValue(value);
    const values = fields.get(key) ?? [];
    values.push(text);
    fields.set(key, values);
    _headerTouch(this);
  },
  set(this: Headers, name: string, value: string): void {
    _headerArguments("set", arguments.length, 2);
    const fields = _headerList(this);
    fields.set(_headerName(name), [_headerValue(value)]);
    _headerTouch(this);
  },
  delete(this: Headers, name: string): void {
    _headerArguments("delete", arguments.length, 1);
    _headerList(this).delete(_headerName(name));
    _headerTouch(this);
  },
  get(this: Headers, name: string): string | null {
    _headerArguments("get", arguments.length, 1);
    return _headerList(this).get(_headerName(name))?.join(", ") ?? null;
  },
  has(this: Headers, name: string): boolean {
    _headerArguments("has", arguments.length, 1);
    return _headerList(this).has(_headerName(name));
  },
  getSetCookie(this: Headers): string[] { return [...(_headerList(this).get("set-cookie") ?? [])]; },
  entries(this: Headers): IterableIterator<[string, string]> { return _headerIterator(this, (pair) => pair); },
  keys(this: Headers): IterableIterator<string> { return _headerIterator(this, ([name]) => name); },
  values(this: Headers): IterableIterator<string> { return _headerIterator(this, ([, value]) => value); },
  forEach<This>(this: Headers, callback: (this: This, value: string, name: string, parent: Headers) => void, thisArg: This): void {
    for (const [name, value] of this) callback.call(thisArg, value, name, this);
  },
  [Symbol.iterator](this: Headers): IterableIterator<[string, string]> { return this.entries(); },
});
const _WorkersHeaders = function Headers(this: Headers, init?: HeadersInit): Headers {
  if (!new.target) throw new TypeError("Illegal constructor");
  const headers: Headers = Reflect.construct(_NativeHeaders, [], new.target);
  _headerState(headers);
  if (init === undefined) return headers;
  if (init == null) throw new TypeError("Failed to construct 'Headers': constructor parameter 1 is not of type 'Headers or Sequence or object'.");
  if ((typeof init !== "object" && typeof init !== "function")) {
    throw new TypeError("Failed to construct 'Headers': constructor parameter 1 is not of type 'Headers or Sequence or object'.");
  }
  // Union conversion reads the method first: a record falls through when it is missing.
  // init is an object or function past the check above, so this read is checked.
  const method: unknown = Reflect.get(init, Symbol.iterator);
  if (method !== undefined && method !== null) {
    // The retrieved method says sequence; iterating a non-iterable throws, as conversion would.
    const pairs: Iterable<unknown> = init as Iterable<unknown>;
    for (const pair of pairs) {
      if (typeof pair !== "object" || pair === null) throw new TypeError("To initialize a Headers object from a sequence, each inner sequence must have exactly two elements.");
      // A pair is itself a sequence; Array.from reads it like conversion would.
      const sequence: ArrayLike<unknown> = pair as ArrayLike<unknown>;
      const entry = Array.from(sequence);
      if (entry.length !== 2) throw new TypeError("To initialize a Headers object from a sequence, each inner sequence must have exactly two elements.");
      headers.append(`${entry[0]}`, `${entry[1]}`);
    }
  } else {
    // Record conversion, in spec order: ownKeys, then per key the descriptor,
    // the key string (which throws for symbols), and the value.
    for (const key of Reflect.ownKeys(init)) {
      const desc = Reflect.getOwnPropertyDescriptor(init, key);
      if (!desc || !desc.enumerable) continue;
      // The key stringifies after the descriptor read, so symbols throw here;
      // the name validates before the value is read.
      const name = _headerName(String(key));
      // The record form ignores empty names, as the Workers dictionary does.
      if (name === "") continue;
      headers.append(name, `${Reflect.get(init, key)}`);
    }
  }
  return headers;
};
Object.defineProperty(_WorkersHeaders, "prototype", { value: Headers.prototype, writable: false });
Object.defineProperty(Headers.prototype, "constructor", { value: _WorkersHeaders });
_defineGlobals({ Headers: _WorkersHeaders });
