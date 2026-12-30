// Keep native key material and permission checks. Public metadata is mutable in
// Workers, so validation reads the original slot getters, never key properties.
const _keyField = (key: CryptoKey, name: string): unknown =>
  _keyAttributes.find(field => field.name === name)!.get.call(key);
const _cryptoName = (algorithm: unknown): string => {
  if (typeof algorithm === "string") return algorithm;
  if (algorithm && typeof algorithm === "object" && "name" in algorithm) return String(algorithm.name);
  return "";
};
const _cryptoTypeError = (method: string, index: number, type: string): TypeError =>
  new TypeError(`Failed to execute '${method}' on 'SubtleCrypto': parameter ${index + 1} is not of type '${type}'.`);
const _cryptoBytes = (value: unknown): value is CryptoBytes => value instanceof ArrayBuffer || ArrayBuffer.isView(value);
const _cryptoKey = (value: unknown, method: string, index: number): CryptoKey => {
  if (value instanceof CryptoKey) {
    try { _keyField(value, "type"); return value; } catch { /* The prototype alone is not a key. */ }
  }
  throw _cryptoTypeError(method, index, "CryptoKey");
};
const _cryptoError = (name: string, message: string): DOMException => new DOMException(message, name);
const _secretUsages: Record<string, readonly string[]> = {
  HMAC: ["sign", "verify"],
  "AES-GCM": ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
  "AES-CBC": ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
  "AES-CTR": ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
  "AES-KW": ["wrapKey", "unwrapKey"],
  HKDF: ["deriveKey", "deriveBits"], PBKDF2: ["deriveKey", "deriveBits"],
};
const _importUsages = (algorithm: unknown, usages: unknown): void => {
  const name = _cryptoName(algorithm).toUpperCase();
  const allowed = _secretUsages[name];
  if (!allowed || !Array.isArray(usages)) return;
  for (const usage of usages) {
    if (!allowed.includes(String(usage))) {
      throw _cryptoError("SyntaxError", `Attempt to import secret ${name} key with invalid usage "${String(usage)}".`);
    }
  }
};
/// Algorithm names SubtleCrypto recognizes, uppercased. A key's algorithm is
/// always one of them, so a requested name outside this set is NotSupportedError
/// from the engine, never an InvalidAccessError mismatch with the key.
const _knownAlgorithms: Record<string, true> = {
  "AES-CBC": true, "AES-CTR": true, "AES-GCM": true, "AES-KW": true,
  ECDH: true, ECDSA: true, ED25519: true,
  HMAC: true, HKDF: true, PBKDF2: true, "RSA-OAEP": true, "RSA-PSS": true,
  "RSASSA-PKCS1-V1_5": true, "SHA-1": true, "SHA-256": true, "SHA-384": true,
  "SHA-512": true, X25519: true,
};
/// HKDF and PBKDF2 keys are not registered for the export operation, so the
/// engine reports NotSupportedError for them before any extractable check.
const _unexportable: Record<string, true> = { HKDF: true, PBKDF2: true };
/// The KDF's public key, when it names one: only a real public CryptoKey
/// passes. Anything else is the engine's to reject, except a real secret or
/// private key, which the operation reports as InvalidAccessError before it
/// validates anything derived from the call.
const _derivedPublic = (algorithm: unknown): void => {
  const params = (typeof algorithm === "object" && algorithm !== null ? algorithm : {}) as { public?: unknown };
  if (!(params.public instanceof CryptoKey)) return;
  let type: unknown;
  try { type = _keyField(params.public, "type"); } catch { return; }
  if (type !== undefined && type !== "public") {
    throw _cryptoError("InvalidAccessError", `The provided key has type "${String(type)}", not "public"`);
  }
};

// Algorithm, key, byte arguments, usage-list argument, algorithm dictionary.
const _cryptoCalls: Record<string, readonly [number, number, readonly number[], number, string]> = {
  digest: [0, -1, [1], -1, "HashAlgorithm"],
  importKey: [2, -1, [], 4, "ImportKeyAlgorithm"],
  exportKey: [-1, 1, [], -1, ""],
  generateKey: [0, -1, [], 2, "GenerateKeyAlgorithm"],
  sign: [0, 1, [2], -1, "SignAlgorithm"],
  verify: [0, 1, [2, 3], -1, "SignAlgorithm"],
  encrypt: [0, 1, [2], -1, "EncryptAlgorithm"],
  decrypt: [0, 1, [2], -1, "EncryptAlgorithm"],
  wrapKey: [3, 2, [], -1, "EncryptAlgorithm"],
  unwrapKey: [3, 2, [1], 6, "EncryptAlgorithm"],
  deriveBits: [0, 1, [], -1, "DeriveKeyAlgorithm"],
  deriveKey: [0, 1, [], 4, "DeriveKeyAlgorithm"],
};
for (const [method, [algorithmIndex, keyIndex, bytes, usagesIndex, dictionary]] of Object.entries(_cryptoCalls)) {
  const native = Reflect.get(SubtleCrypto.prototype, method);
  Object.defineProperty(SubtleCrypto.prototype, method, {
    value: { async [method](this: SubtleCrypto, ...args: unknown[]) {
      if (method === "digest" && args.length === 0) throw _cryptoTypeError(method, 0, "string or HashAlgorithm");
      if (method === "wrapKey") _cryptoKey(args[1], method, 1);
      const key = keyIndex < 0 ? null : _cryptoKey(args[keyIndex], method, keyIndex);
      for (const index of bytes) if (!_cryptoBytes(args[index])) throw _cryptoTypeError(method, index, "BufferSource");
      if (usagesIndex >= 0 && !Array.isArray(args[usagesIndex])) throw _cryptoTypeError(method, usagesIndex, "Array");
      let algorithm = algorithmIndex < 0 ? undefined : args[algorithmIndex];
      if (algorithmIndex >= 0 && algorithm == null) {
        throw new TypeError(`Cannot initialize ${dictionary} with required members from an undefined or null value.`);
      }
      const name = _cryptoName(algorithm);
      const normalized = name.toUpperCase();
      if (normalized === "NODE-ED25519") {
        algorithm = "Ed25519";
        args[algorithmIndex] = algorithm;
      }
      if (key && algorithmIndex >= 0 && _knownAlgorithms[_cryptoName(algorithm).toUpperCase()] === true) {
        const keyName = _cryptoName(_keyField(key, "algorithm"));
        if (_cryptoName(algorithm).toUpperCase() !== keyName.toUpperCase()) {
          throw _cryptoError("InvalidAccessError", `Requested algorithm "${name}" does not match this CryptoKey's algorithm "${keyName}".`);
        }
        const usages = _keyField(key, "usages");
        if (!Array.isArray(usages) || !usages.includes(method)) {
          throw _cryptoError("InvalidAccessError", `Requested key usage "${method}" does not match any usage listed in this CryptoKey.`);
        }
      }
      if (method === "exportKey" && key && !_keyField(key, "extractable")) {
        const keyAlgorithm = _cryptoName(_keyField(key, "algorithm"));
        if (_unexportable[keyAlgorithm.toUpperCase()] === true) {
          throw _cryptoError("NotSupportedError", `Unrecognized or unsupported export of "${keyAlgorithm}" requested.`);
        }
        throw _cryptoError("InvalidAccessError", `Attempt to export non-extractable ${keyAlgorithm} key.`);
      }
      if (method === "importKey") {
        const format = String(args[0]);
        if (["raw-secret", "raw-public", "raw-seed"].includes(format)) {
          throw _cryptoError("NotSupportedError", `Key format "${format}" requires the webcrypto_modern_algorithms flag.`);
        }
        if (!["raw", "jwk", "pkcs8", "spki"].includes(format)) {
          throw _cryptoError("NotSupportedError", `Unrecognized key import format "${format}".`);
        }
        _importUsages(algorithm, args[4]);
      }
      if (method === "deriveKey") {
        _derivedPublic(algorithm);
        _importUsages(args[2], args[4]);
      }
      if (normalized === "AES-GCM" && ["encrypt", "decrypt", "wrapKey", "unwrapKey"].includes(method)) {
        if (!algorithm || typeof algorithm !== "object" || !("iv" in algorithm)) {
          throw new TypeError('Missing field "iv" in "algorithm".');
        }
        if (!_cryptoBytes(algorithm.iv)) {
          throw new TypeError("Incorrect type for the 'iv' field on 'EncryptAlgorithm': the provided value is not of type 'BufferSource'.");
        }
        if ("tagLength" in algorithm && ![32, 64, 96, 104, 112, 120, 128].includes(Number(algorithm.tagLength))) {
          throw _cryptoError("OperationError", `Invalid AES-GCM tag length ${Number(algorithm.tagLength)}.`);
        }
      }
      if (method === "deriveBits" && ["PBKDF2", "HKDF"].includes(normalized) && typeof args[2] === "number" && args[2] % 8) {
        throw _cryptoError("OperationError", `${normalized} requires a derived key length that is a multiple of eight (requested ${args[2]}).`);
      }
      if (normalized === "PBKDF2" && algorithm && typeof algorithm === "object" && "iterations" in algorithm && Number(algorithm.iterations) === 0) {
        throw _cryptoError("OperationError", "PBKDF2 requires a positive iteration count (requested 0).");
      }
      try {
        return await Reflect.apply(native, this, args);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        if (error.message === "A key needs a use") throw _cryptoError("SyntaxError", "Secret/private CryptoKeys must have at least one usage.");
        if (error.name === "NotSupportedError" && method === "digest") {
          throw _cryptoError("NotSupportedError", "Unrecognized or unimplemented digest algorithm requested.");
        }
        if (error.name === "NotSupportedError" && method === "generateKey" && error.message === `${name} is not supported`) {
          throw _cryptoError("NotSupportedError", `Unrecognized key generation algorithm "${name}" requested.`);
        }
        throw error;
      }
    } }[method],
  });
  Object.defineProperty(Reflect.get(SubtleCrypto.prototype, method), "length", { value: native.length });
}
const _nativeTimingSafeEqual = SubtleCrypto.prototype.timingSafeEqual;
Object.defineProperty(SubtleCrypto.prototype, "timingSafeEqual", {
  value: function timingSafeEqual(a: CryptoBytes, b: CryptoBytes): boolean {
    if (_cryptoBytes(a) && _cryptoBytes(b) && a.byteLength !== b.byteLength) throw new TypeError("Input buffers must have the same byte length.");
    return _nativeTimingSafeEqual.call(this, a, b);
  },
});
const _nativeRandomValues = crypto.getRandomValues;
Object.defineProperty(_cryptoProto, "getRandomValues", {
  value: function getRandomValues<T extends ArrayBufferView>(value: T): T {
    if (!ArrayBuffer.isView(value)) throw new TypeError("Failed to execute 'getRandomValues' on 'Crypto': parameter 1 is not of type 'ArrayBufferView'.");
    if (value instanceof Float32Array || value instanceof Float64Array || value instanceof Float16Array || value instanceof DataView) {
      throw _cryptoError("TypeMismatchError", "ArrayBufferView argument to getRandomValues() must be an integer-typed view.");
    }
    if (value.byteLength > 65536) throw _cryptoError("QuotaExceededError", `getRandomValues() only accepts buffers of size <= 64K but provided ${value.byteLength} bytes.`);
    _nativeRandomValues.call(this, value);
    return value;
  },
});
