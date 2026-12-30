// Preserve native URL slots and subclass construction while translating the
// parser's failure at the Workers API boundary.
const _WorkersURL = new Proxy(URL, {
  construct(target, args: ConstructorParameters<typeof URL>, newTarget) {
    const input = `${args[0]}`;
    const base = args[1] === undefined ? undefined : `${args[1]}`;
    try { return Reflect.construct(target, [input, base], newTarget); }
    catch (error) {
      if (!(error instanceof TypeError) || error.message !== "new URL(...) received an invalid URL or base URL.") throw error;
      throw new TypeError("Invalid URL string.");
    }
  },
});
Object.defineProperty(URL.prototype, "constructor", { value: _WorkersURL });
const _searchParamsDescriptor = Object.getOwnPropertyDescriptor(URL.prototype, "searchParams")!;
Object.defineProperty(URL.prototype, "searchParams", {
  ..._searchParamsDescriptor,
  set(this: URL) {
    _searchParamsDescriptor.get!.call(this);
    throw new TypeError("Cannot assign to read only property 'searchParams' of object '[object URL]'");
  },
});

const _WorkersTextDecoder = new Proxy(TextDecoder, {
  construct(target, args: ConstructorParameters<typeof TextDecoder>, newTarget) {
    const label = args[0] === undefined ? "utf-8" : `${args[0]}`;
    try { return Reflect.construct(target, [label, args[1]], newTarget); }
    catch (error) {
      if (!(error instanceof RangeError) || !/^The ".*" encoding is not supported$/.test(error.message)) throw error;
      throw new RangeError(`"${label}" is not a valid encoding.`);
    }
  },
});
Object.defineProperty(TextDecoder.prototype, "constructor", { value: _WorkersTextDecoder });
const _decodeText = TextDecoder.prototype.decode;
Object.defineProperty(TextDecoder.prototype, "decode", {
  value: function decode(this: TextDecoder, ...args: Parameters<TextDecoder["decode"]>): string {
    try { return Reflect.apply(_decodeText, this, args); }
    catch (error) {
      if (!(error instanceof TypeError) || !error.message.startsWith("The encoded data was not valid for encoding ")) throw error;
      throw new TypeError("Failed to decode input.");
    }
  },
});
_defineGlobals({ URL: _WorkersURL, TextDecoder: _WorkersTextDecoder });
