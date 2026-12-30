// DER for the key formats exposed by node:crypto. Private EC and OKP
// keys without a public point get one from the same host as Web Crypto.
import { Buffer } from "node:buffer";

export type Curve = "P-256" | "P-384" | "P-521" | "Ed25519" | "X25519";
export type Rsa = { kind: "rsa" | "rsa-pss"; n: Buffer; e: Buffer; secret?: Buffer[]; restrictions?: Pss };
export type Key = Rsa | { kind: "ec" | "ed25519" | "x25519"; curve: Curve; point: Buffer; secret?: Buffer };
export type Encoding = { format?: string; type?: string; cipher?: string; passphrase?: unknown };
export type Pss = { hashAlgorithm: string; mgf1HashAlgorithm: string; saltLength: number };

const curves: Record<Curve, string> = {
  "P-256": "2a8648ce3d030107", "P-384": "2b81040022", "P-521": "2b81040023",
  Ed25519: "2b6570", X25519: "2b656e",
};
const rsa = "2a864886f70d010101", pss = "2a864886f70d01010a", mgf = "2a864886f70d010108", ec = "2a8648ce3d0201";
const pbes2 = "2a864886f70d01050d", pbkdf2 = "2a864886f70d01050c";
const hmacSha1 = "2a864886f70d0207", hmacSha256 = "2a864886f70d0209";
const hmacSha384 = "2a864886f70d020a", hmacSha512 = "2a864886f70d020b";
const cbcCiphers: Record<string, { oid: string; size: number }> = {
  "aes-128-cbc": { oid: "608648016503040102", size: 16 },
  "aes-192-cbc": { oid: "608648016503040116", size: 24 },
  "aes-256-cbc": { oid: "60864801650304012a", size: 32 },
};
const hashes: Record<string, string> = {
  sha1: "2b0e03021a", sha256: "608648016503040201", sha384: "608648016503040202", sha512: "608648016503040203",
};
export const invalid = (message = "Invalid key or encoding"): never => { throw new TypeError(message); };
const whole = (data: Uint8Array): Buffer => Buffer.from(data.buffer, data.byteOffset, data.byteLength);
export const b64 = (bytes: Uint8Array): string => whole(bytes).toString("base64");
export function host(data: Uint8Array, op: string, ...args: unknown[]): Buffer {
  const result = __bless_crypto(data, op, ...args);
  return typeof result === "string" ? Buffer.from(result, "base64") : invalid("Failed to " + op);
}

export const curveOf = (name: unknown): Curve => {
  switch (name) {
    case "P-256": case "prime256v1": case "secp256r1": return "P-256";
    case "P-384": case "secp384r1": return "P-384";
    case "P-521": case "secp521r1": return "P-521";
    case "Ed25519": case "X25519": return name;
    default: return invalid("Unsupported elliptic curve");
  }
};

export function curveKey(curve: Curve, point?: Buffer, secret?: Buffer): Key {
  const kind = curve === "Ed25519" ? "ed25519" : curve === "X25519" ? "x25519" : "ec";
  if (secret) {
    const derived = host(Buffer.alloc(0), "public", curve, b64(secret));
    if (point && !point.equals(derived)) return invalid("Inconsistent key pair");
    point = derived;
  } else if (!point || !__bless_crypto(point, "isPublic", curve)) return invalid();
  return { kind, curve, point, secret };
}

const concat = (...parts: Uint8Array[]): Buffer => Buffer.concat(parts);
const octets = (...bytes: number[]): Buffer => Buffer.from(bytes);
function field(tag: number, body: Buffer): Buffer {
  const n = body.length;
  if (n > 65535) return invalid();
  const head = n < 128 ? octets(tag, n) : n < 256 ? octets(tag, 129, n) : octets(tag, 130, n >> 8, n & 255);
  return concat(head, body);
}
const sequence = (...items: Buffer[]): Buffer => field(48, concat(...items));
const oid = (id: string): Buffer => field(6, Buffer.from(id, "hex"));
const bits = (data: Buffer): Buffer => field(3, concat(octets(0), data));
const integer = (data: Buffer): Buffer => {
  let i = 0;
  while (i + 1 < data.length && data[i] === 0) i++;
  const n = data.subarray(i);
  return field(2, n[0] >= 128 ? concat(octets(0), n) : n);
};
const zero = integer(octets(0)), one = integer(octets(1)), nil = octets(5, 0);

function passphrase(value: unknown): Buffer {
  if (typeof value === "string") return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return whole(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  return invalid("Invalid passphrase");
}

function keyError(code: string, message: string): never {
  const error = new Error(message);
  Object.defineProperty(error, "code", { value: code });
  throw error;
}

const cipherSpec = (cipher: unknown): { oid: string; size: number } => {
  const spec = typeof cipher === "string" ? cbcCiphers[cipher.toLowerCase()] : undefined;
  return spec ?? invalid("Unsupported private key cipher");
};

export function encryptPkcs8(plain: Buffer, cipher: unknown, password: unknown, random: (size: number) => Buffer): Buffer {
  const spec = cipherSpec(cipher);
  if (password === undefined) return keyError("ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key");
  const salt = random(16), iv = random(16), rounds = 2048;
  const key = host(passphrase(password), "pbkdf2", "SHA-256", b64(salt), rounds, spec.size);
  const sealed = host(plain, "sealCbc", b64(key), b64(iv));
  const params = sequence(sequence(oid(pbkdf2), sequence(field(4, salt), integer(octets(rounds >> 8, rounds & 255)),
    sequence(oid(hmacSha256), nil))), sequence(oid(spec.oid), field(4, iv)));
  return sequence(sequence(oid(pbes2), params), field(4, sealed));
}

export function isEncryptedPkcs8(data: Buffer): boolean {
  try {
    const outer = unpack(data), algorithm = outer.nested();
    return algorithm.id() === pbes2;
  } catch { return false; }
}

export function decryptPkcs8(data: Buffer, password: unknown): Buffer {
  if (password === undefined) return keyError("ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key");
  try {
    const outer = unpack(data), alg = outer.nested();
    if (alg.id() !== pbes2) return invalid();
    const params = alg.nested(), derivation = params.nested();
    if (derivation.id() !== pbkdf2) return invalid();
    const kdf = derivation.nested(), salt = kdf.read(4), countBytes = kdf.number();
    if (countBytes.length > 4) return invalid();
    const rounds = countBytes.reduce((n, byte) => n * 256 + byte, 0);
    // Absent keyLength means "derive the cipher's size" (-1); an explicit 0 never
    // matches and fails closed, like Node. SHA-384/512 PRFs verify here but stay
    // out of the shared assertions: workerd rejects them.
    let keyLength = -1;
    if (kdf.peek() === 2) {
      const bytes = kdf.number();
      if (bytes.length > 1) return invalid();
      keyLength = bytes[0];
    }
    let hash = "SHA-1";
    if (kdf.peek() === 48) {
      const prf = kdf.nested();
      const id = prf.id();
      hash = id === hmacSha512 ? "SHA-512" : id === hmacSha384 ? "SHA-384" :
        id === hmacSha256 ? "SHA-256" : id === hmacSha1 ? "SHA-1" : invalid();
      if (prf.peek() === 5 && prf.read(5).length) return invalid();
      prf.done();
    }
    kdf.done(); derivation.done();
    const encryption = params.nested(), cipher = encryption.id();
    const spec = Object.values(cbcCiphers).find((item) => item.oid === cipher) ?? invalid();
    if (keyLength !== -1 && keyLength !== spec.size) return invalid();
    const iv = encryption.read(4);
    encryption.done(); params.done(); alg.done();
    const sealed = outer.read(4);
    outer.done();
    const key = host(passphrase(password), "pbkdf2", hash, b64(salt), rounds, spec.size);
    return host(sealed, "openCbc", b64(key), b64(iv));
  } catch {
    return keyError("ERR_OSSL_BAD_DECRYPT", "bad decrypt");
  }
}

function legacyKey(password: unknown, iv: Buffer, size: number): Buffer {
  const phrase = passphrase(password), salt = iv.subarray(0, 8);
  const parts: Buffer[] = [];
  let previous = Buffer.alloc(0), length = 0;
  while (length < size) {
    previous = host(Buffer.concat([previous, phrase, salt]), "digest", "MD5");
    parts.push(previous);
    length += previous.length;
  }
  return Buffer.concat(parts).subarray(0, size);
}

export function encryptLegacy(plain: Buffer, cipher: unknown, password: unknown, random: (size: number) => Buffer): { raw: Buffer; iv: Buffer } {
  const spec = cipherSpec(cipher);
  if (password === undefined) return keyError("ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key");
  const iv = random(16);
  return { raw: host(plain, "sealCbc", b64(legacyKey(password, iv, spec.size)), b64(iv)), iv };
}

export function decryptLegacy(sealed: Buffer, cipher: string, iv: Buffer, password: unknown): Buffer {
  if (password === undefined) return keyError("ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key");
  const spec = cipherSpec(cipher);
  if (iv.length !== 16) return invalid("Unsupported private key cipher");
  try { return host(sealed, "openCbc", b64(legacyKey(password, iv, spec.size)), b64(iv)); }
  catch { return keyError("ERR_OSSL_BAD_DECRYPT", "bad decrypt"); }
}

class Reader {
  data: Buffer;
  at = 0;
  constructor(data: Buffer) { this.data = data; }
  peek(): number { return this.data[this.at]; }
  done(): void { if (this.at !== this.data.length) invalid(); }
  read(tag: number): Buffer {
    const d = this.data;
    if (this.at + 2 > d.length || d[this.at++] !== tag) return invalid();
    let n = d[this.at++];
    if (n >= 128) {
      const len = n - 128;
      if (len < 1 || len > 2 || this.at + len > d.length || !d[this.at]) return invalid();
      n = d[this.at++];
      if (len === 2) n = 256 * n + d[this.at++];
      if (n < 128) return invalid();
    }
    const start = this.at;
    this.at += n;
    if (this.at > d.length) return invalid();
    return d.subarray(start, this.at);
  }
  nested(tag = 48): Reader { return new Reader(this.read(tag)); }
  id(): string { return this.read(6).toString("hex"); }
  number(): Buffer {
    const n = this.read(2);
    if (!n.length || n[0] > 127 || (n.length > 1 && !n[0] && n[1] < 128)) return invalid();
    return n.length > 1 && n[0] === 0 ? n.subarray(1) : n;
  }
  point(): Buffer {
    const data = this.read(3);
    return data[0] === 0 ? data.subarray(1) : invalid();
  }
}

function unpack(data: Buffer): Reader {
  const outer = new Reader(data);
  const items = outer.nested();
  outer.done();
  return items;
}

export function ecdsaDer(signature: Buffer): Buffer {
  const width = signature.length / 2;
  return sequence(integer(signature.subarray(0, width)), integer(signature.subarray(width)));
}

export function ecdsaPlain(signature: Buffer, width: number): Buffer | undefined {
  try {
    const r = unpack(signature);
    const out = Buffer.alloc(2 * width);
    for (const end of [width, 2 * width]) {
      const part = r.number();
      if (part.length > width) return;
      part.copy(out, end - part.length);
    }
    r.done();
    return out;
  } catch { return; }
}

const hashId = (name: string): Buffer => sequence(oid(hashes[name] || invalid("Unsupported PSS hash")), nil);
function algorithm(key: Key): Buffer {
  if ("curve" in key) return key.kind === "ec" ? sequence(oid(ec), oid(curves[key.curve])) : sequence(oid(curves[key.curve]));
  if (key.kind === "rsa") return sequence(oid(rsa), nil);
  const params = key.restrictions;
  if (!params) return sequence(oid(pss));
  const parts: Buffer[] = [];
  if (params.hashAlgorithm !== "sha1") parts.push(field(160, hashId(params.hashAlgorithm)));
  if (params.mgf1HashAlgorithm !== "sha1") parts.push(field(161, sequence(oid(mgf), hashId(params.mgf1HashAlgorithm))));
  const salt = params.saltLength;
  if (salt !== 20) parts.push(field(162, integer(octets(salt >> 8, salt & 255))));
  return sequence(oid(pss), sequence(...parts));
}

function readHash(alg: Reader): string {
  const name = alg.id();
  if (alg.peek() === 5 && alg.read(5).length) return invalid();
  alg.done();
  return Object.keys(hashes).find((key) => hashes[key] === name) ?? invalid();
}

function readPss(params: Reader): Pss {
  let hashAlgorithm = "sha1", mgf1HashAlgorithm = "sha1", saltLength = 20;
  if (params.peek() === 160) hashAlgorithm = readHash(unpack(params.read(160)));
  if (params.peek() === 161) {
    const mask = unpack(params.read(161));
    if (mask.id() !== mgf) return invalid();
    mgf1HashAlgorithm = readHash(mask.nested());
    mask.done();
  }
  if (params.peek() === 162) {
    const salt = params.nested(162);
    const bytes = salt.number();
    if (bytes.length > 2) return invalid();
    saltLength = parseInt(bytes.toString("hex"), 16);
    salt.done();
  }
  params.done();
  return { hashAlgorithm, mgf1HashAlgorithm, saltLength };
}

function readCurve(id: string): Curve {
  for (const name of ["P-256", "P-384", "P-521", "Ed25519", "X25519"]) {
    const curve = curveOf(name);
    if (curves[curve] === id) return curve;
  }
  return invalid();
}
function version(reader: Reader, v: number): void {
  if (!reader.number().equals(octets(v))) invalid();
}
function readEc(r: Reader, named?: Curve): Key {
  version(r, 1);
  const secret = r.read(4);
  if (r.peek() === 160) {
    const params = r.nested(160);
    const curve = readCurve(params.id());
    params.done();
    if (named && named !== curve) return invalid();
    named = curve;
  }
  if (!named || !named.startsWith("P-")) return invalid();
  let point;
  if (r.peek() === 161) {
    const pub = r.nested(161);
    point = pub.point();
    pub.done();
  }
  r.done();
  return curveKey(named, point, secret);
}

function readRsa(r: Reader, isPrivate: boolean): Rsa {
  if (isPrivate) version(r, 0);
  const n = r.number(), e = r.number();
  const secret = isPrivate ? Array.from({ length: 6 }, () => r.number()) : undefined;
  r.done();
  return { kind: "rsa", n, e, secret };
}

export function parseDer(data: Buffer, type: string, wantPrivate: boolean): Key {
  const r = unpack(data);
  if (type === "sec1") return readEc(r);
  if (type === "pkcs1") return readRsa(r, wantPrivate);
  const priv = type === "pkcs8";
  if (!priv && type !== "spki") return invalid();
  if (priv) version(r, 0);
  const alg = r.nested();
  const scheme = alg.id();
  const key = priv ? r.read(4) : r.point();
  r.done();
  if (scheme === rsa || scheme === pss) {
    const result = readRsa(unpack(key), priv);
    if (scheme === pss) {
      result.kind = "rsa-pss";
      if (alg.peek() === 48) result.restrictions = readPss(alg.nested());
    } else if (alg.peek() === 5 && alg.read(5).length) return invalid();
    alg.done();
    return result;
  }
  const curve = readCurve(scheme === ec ? alg.id() : scheme);
  alg.done();
  if ((scheme === ec) !== curve.startsWith("P-")) return invalid();
  if (!priv) return curveKey(curve, key);
  if (scheme === ec) return readEc(unpack(key), curve);
  const inner = new Reader(key);
  const secret = inner.read(4);
  inner.done();
  return curveKey(curve, undefined, secret);
}

const fields = ["n", "e", "d", "p", "q", "dp", "dq", "qi"];
export function parseJwk(value: Record<string, unknown>): Key {
  const read = (field: string): Buffer => {
    const data = value[field];
    if (typeof data !== "string" || !/^[a-zA-Z0-9_-]+$/.test(data)) return invalid();
    const bytes = Buffer.from(data, "base64url");
    if (bytes.toString("base64url") !== data) return invalid();
    return bytes;
  };
  if (value.kty === "RSA") return { kind: "rsa", n: read("n"), e: read("e"), secret: value.d === undefined ? undefined : fields.slice(2).map(read) };
  const curve = curveOf(value.crv);
  if (curve !== value.crv || value.kty !== (curve.startsWith("P-") ? "EC" : "OKP")) return invalid();
  const x = read("x"), y = value.kty === "EC" ? read("y") : undefined;
  if (y && y.length !== x.length) return invalid();
  return curveKey(curve, y ? concat(octets(4), x, y) : x, value.d === undefined ? undefined : read("d"));
}

function jwk(key: Key): Record<string, string> {
  const out: Record<string, string> = {};
  if ("curve" in key) {
    const n = (key.point.length - 1) / 2;
    out.kty = key.kind === "ec" ? "EC" : "OKP";
    out.x = (key.kind === "ec" ? key.point.subarray(1, n + 1) : key.point).toString("base64url");
    if (key.kind === "ec") out.y = key.point.subarray(n + 1).toString("base64url");
    out.crv = key.curve;
    if (key.secret) out.d = key.secret.toString("base64url");
  } else {
    if (key.kind === "rsa-pss") return keyError("ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE", "Unsupported JWK Key Type.");
    out.kty = "RSA";
    [key.n, key.e, ...key.secret ?? []].forEach((value, i) => { out[fields[i]] = value.toString("base64url"); });
  }
  return out;
}

export const pemTypes: Record<string, string> = {
  "PUBLIC KEY": "spki", "PRIVATE KEY": "pkcs8", "ENCRYPTED PRIVATE KEY": "pkcs8", "EC PRIVATE KEY": "sec1", "RSA PUBLIC KEY": "pkcs1", "RSA PRIVATE KEY": "pkcs1",
};
export function encode(key: Key, options: Encoding, random?: (size: number) => Buffer): string | Buffer | Record<string, string> {
  if (options.format === "jwk") {
    if (options.cipher !== undefined || options.passphrase !== undefined) {
      return keyError("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS", "The selected key encoding jwk does not support encryption.");
    }
    return jwk(key);
  }
  const type = options.type ?? (key.secret ? "pkcs8" : "spki");
  let raw: Buffer;
  if ("curve" in key) {
    raw = key.point;
    if (key.secret) {
      if (key.kind === "ec") {
        const params = type === "sec1" ? [field(160, oid(curves[key.curve]))] : [];
        raw = sequence(one, field(4, key.secret), ...params, field(161, bits(key.point)));
      } else raw = field(4, key.secret);
    }
  } else {
    const numbers = [integer(key.n), integer(key.e)];
    raw = key.secret ? sequence(zero, ...numbers, ...key.secret.map(integer)) : sequence(...numbers);
  }
  let label: string;
  if (type === "spki" && !key.secret) { raw = sequence(algorithm(key), bits(raw)); label = "PUBLIC KEY"; }
  else if (type === "pkcs8" && key.secret) { raw = sequence(zero, algorithm(key), field(4, raw)); label = "PRIVATE KEY"; }
  else if (type === "pkcs1" && key.kind === "rsa") label = key.secret ? "RSA PRIVATE KEY" : "RSA PUBLIC KEY";
  else if (type === "sec1" && key.secret && key.kind === "ec") label = "EC PRIVATE KEY";
  else return invalid();
  let legacyHeader = "";
  // Encryption options on a public key are ignored, as in Node.
  if ((options.cipher || options.passphrase !== undefined) && key.secret) {
    const bytes = random ?? invalid("Randomness unavailable");
    if (type === "pkcs8") {
      raw = encryptPkcs8(raw, options.cipher, options.passphrase, bytes);
      label = "ENCRYPTED PRIVATE KEY";
    } else if (options.format !== "der" && (type === "pkcs1" || type === "sec1")) {
      const sealed = encryptLegacy(raw, options.cipher, options.passphrase, bytes);
      raw = sealed.raw;
      legacyHeader = "Proc-Type: 4,ENCRYPTED\nDEK-Info: " + String(options.cipher).toUpperCase() + "," + sealed.iv.toString("hex").toUpperCase() + "\n\n";
    } else return invalid("Unsupported encrypted key type");
  }
  if (options.format === "der") return raw;
  if (options.format && options.format !== "pem") return invalid();
  return "-----BEGIN " + label + "-----\n" + legacyHeader + (b64(raw).match(/.{1,64}/g) ?? []).join("\n") + "\n-----END " + label + "-----\n";
}
