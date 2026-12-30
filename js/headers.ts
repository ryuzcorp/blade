// Workers header strings are UTF-8, including non-ASCII names. Keep the native
// brand and prototype, with the field list outside the engine's Latin-1 slots.
const _NativeHeaders = Headers;
const _nativeHeaderEntries = Headers.prototype.entries;
const _headerFields = new WeakMap<Headers, Map<string, string[]>>();
const _headerList = (headers: Headers): Map<string, string[]> => {
  let fields = _headerFields.get(headers);
  if (!fields) {
    fields = new Map();
    for (const [name, value] of _nativeHeaderEntries.call(headers)) {
      const values = fields.get(name) ?? [];
      values.push(value);
      fields.set(name, values);
    }
    _headerFields.set(headers, fields);
  }
  return fields;
};
const _headerName = (value: unknown): string => {
  const name = `${value}`;
  if (/[\x00-\x20\x7f()<>@,;:\\"/\[\]?={}]/.test(name)) throw new TypeError("Invalid header name.");
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
};
const _headerValue = (value: unknown): string => {
  const text = `${value}`.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
  if (/[\0\r\n]/.test(text)) throw new TypeError("Invalid header value.");
  return text;
};
const _headerPairs = (headers: Headers): [string, string][] => {
  const fields = _headerList(headers);
  return [...fields.keys()].sort().flatMap((name): [string, string][] => {
    const values = fields.get(name)!;
    return name === "set-cookie" ? values.map((value) => [name, value]) : [[name, values.join(", ")]];
  });
};
const _headerIterator = <T>(headers: Headers, project: (pair: [string, string]) => T): IteratorObject<T> => {
  _headerList(headers);
  let index = 0;
  let done = false;
  return Iterator.from({
    next(): IteratorResult<T> {
      if (done) return { done: true, value: undefined };
      const pair = _headerPairs(headers)[index++];
      if (pair !== undefined) return { done: false, value: project(pair) };
      done = true;
      return { done: true, value: undefined };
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
  },
  set(this: Headers, name: string, value: string): void {
    _headerArguments("set", arguments.length, 2);
    const fields = _headerList(this);
    fields.set(_headerName(name), [_headerValue(value)]);
  },
  delete(this: Headers, name: string): void {
    _headerArguments("delete", arguments.length, 1);
    _headerList(this).delete(_headerName(name));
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
  _headerFields.set(headers, new Map());
  if (init == null) return headers;
  if ((typeof init !== "object" && typeof init !== "function")) {
    throw new TypeError("Failed to construct 'Headers': constructor parameter 1 is not of type 'Headers or Sequence or object'.");
  }
  if (Symbol.iterator in init) {
    for (const pair of init) {
      const entry = Array.from(pair);
      if (entry.length !== 2) throw new TypeError("To initialize a Headers object from a sequence, each inner sequence must have exactly two elements.");
      headers.append(entry[0], entry[1]);
    }
  } else {
    for (const [name, value] of Object.entries(init)) {
      // The record form ignores empty names, as the Workers dictionary does.
      if (name !== "") headers.append(name, value);
    }
  }
  return headers;
};
Object.defineProperty(_WorkersHeaders, "prototype", { value: Headers.prototype, writable: false });
Object.defineProperty(Headers.prototype, "constructor", { value: _WorkersHeaders });
_defineGlobals({ Headers: _WorkersHeaders });
