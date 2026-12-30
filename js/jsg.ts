// A binding can be reached through its public constructor, even when it has no global name.
const _internal = Symbol();
const _requireInternal = (key: symbol): void => {
  if (key !== _internal) throw new TypeError("Illegal constructor");
};

// Workers' JSG functions publish no formal arguments. Leave TypeScript classes such as D1 alone.
const _bindingMethods = (obj: object): void => {
  for (const name of Object.getOwnPropertyNames(obj)) {
    if (name === "constructor") continue;
    if (typeof obj === "function" && (name === "length" || name === "name" || name === "prototype")) continue;
    const desc = Object.getOwnPropertyDescriptor(obj, name);
    if (!desc) continue;
    if (typeof desc.value === "function" && desc.value.length) Object.defineProperty(desc.value, "length", { value: 0 });
    if (!desc.enumerable) Object.defineProperty(obj, name, { enumerable: true });
  }
};
const _bindingClass = (ctor: { prototype: object; name: string }): void => {
  Object.defineProperty(ctor, "length", { value: 0 });
  _bindingMethods(ctor.prototype);
  _setTag(ctor.prototype, ctor.name);
};

const _recordField = (value: unknown): PropertyDescriptor => ({ value, configurable: true, enumerable: true });

// The host still constructs these classes directly. Their public constructor
// has the same prototype and static methods, but cannot create new instances.
const _illegalConstructor = <T extends { prototype: object }>(ctor: T): T => {
  const exposed = new Proxy(ctor, {
    construct() { throw new TypeError("Illegal constructor"); },
  });
  Object.defineProperty(ctor.prototype, "constructor", { value: exposed });
  return exposed;
};
