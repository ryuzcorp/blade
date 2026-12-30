// Node's synchronous KeyObject operations use the same host calls as
// crypto.subtle. Keep the key bytes out of enumerable object properties.
import { Buffer } from "node:buffer";
import { Writable } from "node:internal/stream_writable";
import { nextTick } from "node:internal/next_tick";
import {
  type Key, type Rsa, type Encoding, type Pss,
  b64, curveOf, decryptLegacy, decryptPkcs8, ecdsaDer, ecdsaPlain, encode, host, invalid, isEncryptedPkcs8, parseDer, parseJwk, pemTypes,
} from "node:internal/key_encoding";

type Options = Encoding & { key?: unknown; padding?: number; saltLength?: number; dsaEncoding?: string };
type Generate = Partial<Pss> & {
  modulusLength?: number; publicExponent?: number; namedCurve?: string;
  privateKeyEncoding?: Encoding; publicKeyEncoding?: Encoding;
};
type Native = {
  PublicKeyObject: { prototype: object };
  PrivateKeyObject: { prototype: object };
  randomBytes: (length: number) => Buffer | undefined;
  constants: Record<string, unknown>;
};
type Callback = (error: unknown, result?: unknown, secret?: unknown) => void;

function binary(value: unknown, encoding?: string): Buffer {
  if (typeof value === "string") return Buffer.from(value, encoding);
  if (ArrayBuffer.isView(value)) return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  return invalid("Expected a string, ArrayBuffer or view");
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function read(value: unknown, priv: boolean, opts: Options): Key {
  if (opts.format === "jwk") return record(value) ? parseJwk(value) : invalid();
  const bytes = binary(value);
  if (opts.format === "der") {
    const encrypted = opts.type === "pkcs8" && isEncryptedPkcs8(bytes);
    return parseDer(encrypted ? decryptPkcs8(bytes, opts.passphrase) : bytes, opts.type ?? "", priv);
  }
  if (opts.format && opts.format !== "pem") return invalid();
  const text = bytes.toString("utf8").trim();
  const match = /^-----BEGIN ([A-Z ]+)-----\s+([\s\S]+?)-----END \1-----$/.exec(text);
  if (!match || !pemTypes[match[1]]) return invalid();
  let encoded = match[2];
  const legacy = /^Proc-Type: 4,ENCRYPTED\s+DEK-Info: ([A-Z0-9-]+),([0-9A-Fa-f]+)\s+([A-Za-z0-9+/=\s]+)$/.exec(encoded);
  if (legacy) encoded = legacy[3];
  if (!/^[A-Za-z0-9+/=\s]+$/.test(encoded)) return invalid();
  let raw = Buffer.from(encoded.replace(/\s/g, ""), "base64");
  if (legacy) raw = decryptLegacy(raw, legacy[1], Buffer.from(legacy[2], "hex"), opts.passphrase);
  return parseDer(match[1] === "ENCRYPTED PRIVATE KEY" ? decryptPkcs8(raw, opts.passphrase) : raw,
    pemTypes[match[1]], match[1].includes("PRIVATE"));
}

function publicPart(key: Key): Key {
  return "curve" in key ? { kind: key.kind, curve: key.curve, point: key.point }
    : { kind: key.kind, n: key.n, e: key.e, restrictions: key.restrictions };
}

function details(key: Key): object {
  if ("curve" in key) {
    if (key.kind !== "ec") return {};
    return { namedCurve: key.curve === "P-256" ? "prime256v1" : key.curve === "P-384" ? "secp384r1" : "secp521r1" };
  }
  return { modulusLength: key.n.length * 8 - (Math.clz32(key.n[0]) - 24), publicExponent: BigInt("0x" + key.e.toString("hex")), ...key.restrictions };
}

function normalize(name: unknown): string {
  if (typeof name !== "string") return invalid("A digest is required");
  const short = name.toLowerCase().replace(/^rsa-/, "").replace(/^sha-/, "sha");
  if (!/^sha(1|256|384|512)$/.test(short)) return invalid("Unsupported digest");
  return short;
}

function pssOptions(options: Generate): Pss | undefined {
  if (options.hashAlgorithm === undefined && options.mgf1HashAlgorithm === undefined && options.saltLength === undefined) return;
  const hashAlgorithm = normalize(options.hashAlgorithm ?? "sha1");
  const mgf1HashAlgorithm = normalize(options.mgf1HashAlgorithm ?? hashAlgorithm);
  const saltLength = options.saltLength ?? (hashAlgorithm === "sha1" ? 20 : Number(hashAlgorithm.slice(3)) / 8);
  if (hashAlgorithm !== mgf1HashAlgorithm || !Number.isInteger(saltLength) || saltLength < 0 || saltLength > 512) return invalid("Unsupported PSS parameters");
  return { hashAlgorithm, mgf1HashAlgorithm, saltLength };
}

function rsaOptions(key: Rsa, digest: string, opts: Options) {
  const padding = opts.padding ?? (key.kind === "rsa-pss" ? 6 : 1);
  if (padding !== 6 && (padding !== 1 || key.kind !== "rsa")) return invalid("Unsupported RSA padding");
  if (padding === 1) return { scheme: "PKCS1", length: 0 };
  const restriction = key.restrictions;
  if (restriction && (restriction.hashAlgorithm !== digest || restriction.mgf1HashAlgorithm !== digest)) return invalid("Digest does not match PSS key");
  const size = digest === "sha1" ? 20 : Number(digest.slice(3)) / 8;
  const max = key.n.length - size - 2;
  const salt = opts.saltLength ?? restriction?.saltLength ?? -2;
  const length = salt === -1 ? size : salt === -2 ? max : salt;
  if (!Number.isInteger(length) || length < (restriction?.saltLength ?? 0) || length > max) return invalid("Invalid PSS salt length");
  return { scheme: "PSS", length };
}

function asyncResult(callback: Callback, run: () => unknown): void {
  if (typeof callback !== "function") return invalid("Expected a callback");
  nextTick(() => {
    let result;
    try { result = run(); } catch (error) { callback(error); return; }
    callback(null, result);
  });
}

export function asymmetric(native: Native) {
  const keys = new WeakMap<object, Key>();
  const packed = new WeakMap<Rsa, string>();
  const empty = Buffer.alloc(0);
  const random = (length: number) => native.randomBytes(length) ?? invalid("Randomness unavailable");
  const lookup = (value: unknown) => record(value) ? keys.get(value) : undefined;
  const requireKey = (value: unknown) => lookup(value) ?? invalid("Expected a KeyObject");
  const options = (value: unknown): Options => record(value) && "key" in value ? value : { key: value };

  function prepare(key: Key): Key {
    if ("curve" in key) return key;
    if (key.n.length < 256 || key.n.length > 512 || !key.n[0] || !(key.n[key.n.length - 1] & 1) ||
        !key.e.length || key.e.length > 8 || !(key.e[key.e.length - 1] & 1) || (key.e.length === 1 && key.e[0] < 3)) {
      return invalid("Unsupported RSA modulus or public exponent");
    }
    if (key.secret && !packed.has(key)) packed.set(key, b64(host(empty, "packRsa", ...[key.n, key.e, ...key.secret].map(b64))));
    return key;
  }

  const methods = {
    get type() { return requireKey(this).secret ? "private" : "public"; },
    get asymmetricKeyType() { return requireKey(this).kind; },
    get asymmetricKeyDetails() { return details(requireKey(this)); },
    export(opts: Encoding) { return encode(requireKey(this), opts, random); },
    equals(other: unknown) {
      const a = requireKey(this), b = lookup(other);
      if (!b || a.kind !== b.kind || !!a.secret !== !!b.secret) return false;
      const left = encode(publicPart(a), { format: "der" }, random);
      const right = encode(publicPart(b), { format: "der" }, random);
      return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right);
    },
  };
  for (const ctor of [native.PublicKeyObject, native.PrivateKeyObject]) {
    for (const name of Object.getOwnPropertyNames(methods)) {
      const descriptor = Object.getOwnPropertyDescriptor(methods, name);
      if (descriptor) Object.defineProperty(ctor.prototype, name, { ...descriptor, enumerable: false });
    }
  }
  for (const [name, value] of Object.entries({
    RSA_PKCS1_PADDING: 1, RSA_PKCS1_PSS_PADDING: 6, RSA_PSS_SALTLEN_DIGEST: -1, RSA_PSS_SALTLEN_AUTO: -2, RSA_PSS_SALTLEN_MAX_SIGN: -2,
  })) Object.defineProperty(native.constants, name, { value });

  function wrap(key: Key): object {
    const obj: object = Object.create((key.secret ? native.PrivateKeyObject : native.PublicKeyObject).prototype);
    keys.set(obj, prepare(key));
    return obj;
  }
  function load(opts: Options, priv: boolean): Key {
    const key = lookup(opts.key) ?? prepare(read(opts.key, priv, opts));
    if (priv && !key.secret) return invalid("Expected a private key");
    return key;
  }
  const createPrivateKey = (value: unknown) => wrap(load(options(value), true));
  const createPublicKey = (value: unknown) => wrap(publicPart(load(options(value), false)));

  function prime(bits: number): Buffer {
    const seed = random(32);
    for (let count = 0; ; count++) {
      const found = __bless_crypto(seed, "searchPrime", bits, count);
      if (typeof found === "string") return Buffer.from(found, "base64");
      if (found !== false) return invalid("Unsupported RSA modulus length");
    }
  }
  function generate(kind: string, opts: Generate): Key {
    if (kind === "rsa" || kind === "rsa-pss") {
      const bits = opts.modulusLength ?? 0;
      if (!Number.isInteger(bits) || bits < 2048 || bits > 4096 || bits % 128 || (opts.publicExponent ?? 65537) !== 65537) return invalid("Unsupported RSA parameters");
      const restrictions = kind === "rsa-pss" ? pssOptions(opts) : undefined;
      const encoded = host(prime(bits), "newRsa", bits, b64(prime(bits)));
      const parts: Buffer[] = [];
      for (let i = 0; i < encoded.length;) {
        const size = 256 * encoded[i] + encoded[i + 1];
        parts.push(encoded.subarray(i + 2, i + 2 + size));
        i += size + 2;
      }
      return { kind, n: parts[0], e: parts[1], secret: parts.slice(2), restrictions };
    }
    const curve = kind === "ec" ? curveOf(opts.namedCurve) : kind === "ed25519" ? "Ed25519" : kind === "x25519" ? "X25519" : invalid("Unsupported key type");
    if (kind === "ec" && !curve.startsWith("P-")) return invalid();
    const length = curve === "P-521" ? 66 : curve === "P-384" ? 48 : 32;
    for (;;) {
      const secret = random(length);
      if (curve === "P-521") secret[0] &= 1;
      const value = __bless_crypto(empty, "public", curve, b64(secret));
      if (typeof value === "string") return { kind: curve === "Ed25519" ? "ed25519" : curve === "X25519" ? "x25519" : "ec", curve, secret, point: Buffer.from(value, "base64") };
    }
  }
  function generateKeyPairSync(kind: string, opts: Generate = {}) {
    const key = prepare(generate(kind, opts));
    const pub = publicPart(key);
    return {
      publicKey: opts.publicKeyEncoding ? encode(pub, opts.publicKeyEncoding, random) : wrap(pub),
      privateKey: opts.privateKeyEncoding ? encode(key, opts.privateKeyEncoding, random) : wrap(key),
    };
  }
  function generateKeyPair(kind: string, opts: Generate | Callback, callback?: Callback) {
    const cb = typeof opts === "function" ? opts : callback;
    if (typeof cb !== "function") return invalid("Expected a callback");
    nextTick(() => {
      let pair;
      try { pair = generateKeyPairSync(kind, typeof opts === "function" ? {} : opts); }
      catch (error) { cb(error); return; }
      cb(null, pair.publicKey, pair.privateKey);
    });
  }

  function run(algorithm: unknown, data: Buffer, opts: Options, signature?: Buffer): Buffer | boolean {
    const key = load(opts, !signature);
    const digest = key.kind === "ed25519" && algorithm == null ? "" : normalize(algorithm);
    const hash = digest.toUpperCase().replace("SHA", "SHA-");
    if (!("curve" in key)) {
      const { scheme, length } = rsaOptions(key, digest, opts);
      if (signature) return __bless_crypto(data, "verifyRsa", b64(key.n), b64(key.e), scheme, hash, length, b64(signature)) === true;
      return host(data, "signRsa", packed.get(key), b64(key.n), scheme, hash, b64(random(length)), b64(random(32)));
    }
    if (key.kind === "x25519" || (key.kind === "ed25519" && digest)) return invalid("Invalid signing algorithm");
    if (opts.dsaEncoding && opts.dsaEncoding !== "der" && opts.dsaEncoding !== "ieee-p1363") return invalid("Invalid DSA encoding");
    const der = key.kind === "ec" && opts.dsaEncoding !== "ieee-p1363";
    if (signature) {
      const plain = der ? ecdsaPlain(signature, (key.point.length - 1) / 2) : signature;
      return !!plain && __bless_crypto(data, "verify", key.curve, b64(key.point), hash, b64(plain)) === true;
    }
    const plain = host(data, "sign", key.curve, b64(key.secret ?? invalid()), hash);
    return der ? ecdsaDer(plain) : plain;
  }
  function sign(algorithm: unknown, data: unknown, key: unknown, cb?: Callback) {
    const bytes = binary(data);
    const action = () => run(algorithm, bytes, options(key));
    return cb === undefined ? action() : asyncResult(cb, action);
  }
  function verify(algorithm: unknown, data: unknown, key: unknown, signature: unknown, cb?: Callback) {
    const bytes = binary(data), sig = binary(signature);
    const action = () => run(algorithm, bytes, options(key), sig);
    return cb === undefined ? action() : asyncResult(cb, action);
  }
  function diffieHellman(opts: { privateKey: unknown; publicKey: unknown }) {
    const a = requireKey(opts.privateKey), b = requireKey(opts.publicKey);
    if (!("curve" in a) || !("curve" in b) || !a.secret || b.secret || a.curve !== b.curve || a.kind === "ed25519") return invalid("Incompatible Diffie-Hellman keys");
    return host(b.point, "shared", a.curve, b64(a.secret));
  }

  class SigningStream extends Writable {
    algorithm: string;
    chunks: Buffer[] | undefined = [];
    constructor(algorithm: string) { super(); this.algorithm = normalize(algorithm); }
    update(data: unknown, encoding?: string) {
      if (!this.chunks) return invalid("Already finalized");
      this.chunks.push(binary(data, encoding));
      return this;
    }
    _write(chunk: unknown, encoding: string, callback: (err?: Error | null) => void) {
      this.update(chunk, encoding);
      callback();
    }
    finishData() {
      if (!this.chunks) return invalid("Already finalized");
      const data = Buffer.concat(this.chunks);
      this.chunks = undefined;
      return data;
    }
  }
  class Sign extends SigningStream {
    sign(key: unknown, encoding?: string) {
      const result = run(this.algorithm, this.finishData(), options(key));
      if (typeof result === "boolean") return invalid();
      return encoding ? result.toString(encoding) : result;
    }
  }
  class Verify extends SigningStream {
    verify(key: unknown, signature: unknown, encoding?: string) {
      return run(this.algorithm, this.finishData(), options(key), binary(signature, encoding));
    }
  }
  return {
    createPrivateKey, createPublicKey, generateKeyPairSync, generateKeyPair, sign, verify, diffieHellman, Sign, Verify,
    createSign: (algorithm: string) => new Sign(algorithm), createVerify: (algorithm: string) => new Verify(algorithm),
  };
}
