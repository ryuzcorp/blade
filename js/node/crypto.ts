// `node:crypto`, shadowing the engine's own: its `Hash` and `Hmac` accumulate
// every byte and finalize when the stream does, so `digest()` after `pipe()`
// throws. A hash here stays open through `finish`: the stream pushes the
// digest, and one `digest()` after it still answers, like Node and workerd.
// Input over `MAX_HASH_BYTES` fails closed instead of pinning memory without
// bound. Everything else is the engine's, unchanged.
import { asymmetric } from "node:internal/asymmetric";
import { Buffer } from "node:buffer";
import { fail, outOfRange, unknownEncoding } from "node:internal/codes";
import { nextTick } from "node:internal/next_tick";
import { Transform } from "node:stream";
import type { TransformOptions } from "node:internal/stream_duplex";
import type { Done } from "node:internal/stream_state";

interface CryptoNative {
  createHash: (algorithm: unknown, options?: unknown) => unknown;
  createHmac: (algorithm: unknown, key: unknown, options?: unknown) => unknown;
  hash: (algorithm: unknown, data: unknown, encoding?: string) => Buffer | string;
  randomBytes: (size: unknown, callback?: (error: Error | null, bytes?: Buffer) => void) => Buffer | undefined;
  pseudoRandomBytes: (size: unknown, callback?: (error: Error | null, bytes?: Buffer) => void) => Buffer | undefined;
  randomUUID: () => string;
  randomUUIDv7: () => string;
  getRandomValues: <T extends ArrayBufferView>(view: T) => T;
  randomInt: (min: unknown, max?: unknown, callback?: (...args: never[]) => void) => number | undefined;
  randomFill: (buffer: unknown, offset: unknown, size?: unknown, callback?: (error: Error | null, buffer?: unknown) => void) => void;
  randomFillSync: (buffer: unknown, offset?: number, size?: unknown) => Uint8Array;
  timingSafeEqual: (a: unknown, b: unknown) => boolean;
  pbkdf2: (password: unknown, salt: unknown, iterations: unknown, keylen: unknown, digest: unknown, callback: (error: Error | null, key?: Buffer) => void) => void;
  pbkdf2Sync: (password: unknown, salt: unknown, iterations: unknown, keylen: unknown, digest: unknown) => Buffer;
  hkdf: (digest: unknown, ikm: unknown, salt: unknown, info: unknown, keylen: unknown, callback: (error: Error | null, key?: ArrayBuffer) => void) => void;
  hkdfSync: (digest: unknown, ikm: unknown, salt: unknown, info: unknown, keylen: unknown) => ArrayBuffer;
  webcrypto: typeof crypto;
  subtle: SubtleCrypto;
  CryptoKey: unknown;
  Hash: new (algorithm: unknown, options?: unknown) => Transform;
  Hmac: new (algorithm: unknown, key: unknown, options?: unknown) => Transform;
  KeyObject: new () => unknown;
  PublicKeyObject: new () => unknown;
  PrivateKeyObject: new () => unknown;
  SecretKeyObject: new () => unknown;
  X509Certificate: new () => unknown;
  Certificate: new () => unknown;
  Cipher: () => never;
  Cipheriv: () => never;
  Decipher: () => never;
  Decipheriv: () => never;
  DiffieHellman: new (sizeOrKey: unknown) => unknown;
  DiffieHellmanGroup: new (sizeOrKey: unknown) => unknown;
  ECDH: new (curve: unknown) => unknown;
  Sign: new (algorithm: unknown) => unknown;
  Verify: new (algorithm: unknown) => unknown;
  getHashes: () => string[];
  getCiphers: () => string[];
  getCurves: () => string[];
  getCipherInfo: () => never;
  fips: boolean;
  getFips: () => boolean;
  setFips: () => never;
  secureHeapUsed: () => { total: number; used: number; utilization: number; min: number };
  setEngine: () => never;
  constants: Record<string, unknown>;
  createCipher: () => never;
  createCipheriv: (algorithm: unknown) => never;
  createDecipher: () => never;
  createDecipheriv: (algorithm: unknown) => never;
  createECDH: (curve: unknown) => never;
  createDiffieHellman: () => never;
  createDiffieHellmanGroup: () => never;
  getDiffieHellman: () => never;
  createSecretKey: (key: unknown, encoding?: string) => unknown;
  publicEncrypt: (key: unknown) => never;
  privateDecrypt: (key: unknown) => never;
  privateEncrypt: (key: unknown) => never;
  publicDecrypt: (key: unknown) => never;
  checkPrime: (candidate: unknown) => never;
  checkPrimeSync: (candidate: unknown) => never;
  generatePrime: () => never;
  generatePrimeSync: () => never;
  generateKey: () => never;
  generateKeySync: (type: unknown) => never;
  scrypt: (password: unknown, salt?: unknown, keylen?: unknown, options?: unknown, callback?: unknown) => never;
  scryptSync: (password: unknown, salt?: unknown, keylen?: unknown, options?: unknown) => never;
}

const _base = __ps_lib("crypto", fail, { mode: "node", Buffer, Transform, nextTick }) as CryptoNative;
const _native = Object.assign(_base, asymmetric(_base));
// Before the wrappers take these names below.
const _nativeCreateHash = _native.createHash;
const _nativeCreateHmac = _native.createHmac;

// The engine's hash underneath one that stays a stream: hashing is one-shot
// there, so the whole input stays in memory until the digest, whatever wraps
// it. What one hash keeps above this fails closed.
const MAX_HASH_BYTES = 16 * 1024 * 1024;

interface HashState {
  update(data: unknown, encoding?: unknown): unknown;
  digest(encoding?: string): Buffer | string;
}

// The engine's hash, which also snapshots itself.
interface NativeHash extends HashState {
  copy(): NativeHash;
}

// How many bytes `data` keeps, or -1 when the hash itself refuses it without
// keeping anything.
const _inputLength = (data: unknown, encoding?: unknown): number => {
  if (typeof data === "string") return Buffer.byteLength(data, encoding as string | undefined);
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  return -1;
};

const _encodeDigest = (bytes: Buffer, encoding: string | undefined): Buffer | string => {
  if (encoding === undefined) return bytes;
  const name = String(encoding).toLowerCase().replace(/-/g, "");
  if (name === "buffer") return bytes;
  if (name === "hex") return bytes.toString("hex");
  if (name === "base64") return bytes.toString("base64");
  if (name === "base64url") return bytes.toString("base64url");
  if (name === "latin1" || name === "binary") return bytes.toString("latin1");
  throw unknownEncoding(encoding);
};

class HashStream<State extends HashState> extends Transform {
  protected _inner: State;
  protected _flushed: Buffer | null = null;
  protected _done = false;
  protected _length = 0;
  constructor(inner: State, options?: TransformOptions) {
    super(options);
    this._inner = inner;
  }
  update(data: unknown, encoding?: unknown): this {
    if (this._done || this._flushed !== null || this.writableEnded) fail("ERR_CRYPTO_HASH_FINALIZED");
    const size = _inputLength(data, encoding);
    if (size >= 0 && this._length + size > MAX_HASH_BYTES) {
      throw outOfRange("data", `a hash input of at most ${MAX_HASH_BYTES} bytes`, data);
    }
    this._inner.update(data, encoding);
    if (size >= 0) this._length += size;
    return this;
  }
  digest(encoding?: string): Buffer | string {
    if (this._done) fail("ERR_CRYPTO_HASH_FINALIZED");
    this._done = true;
    if (this._flushed !== null) return _encodeDigest(this._flushed, encoding);
    return this._inner.digest(encoding);
  }
  _transform(chunk: unknown, encoding: string, callback: Done): void {
    try {
      this.update(chunk, encoding);
    } catch (error) {
      callback(error as Error);
      return;
    }
    callback();
  }
  _flush(callback: Done): void {
    try {
      if (this._done) fail("ERR_CRYPTO_HASH_FINALIZED");
      // The engine answers a Buffer when no encoding is given.
      const digest = this._inner.digest() as Buffer;
      this._flushed = digest;
      this.push(Buffer.from(digest));
    } catch (error) {
      callback(error as Error);
      return;
    }
    callback();
  }
}

export class Hash extends HashStream<NativeHash> {
  private _algorithm: unknown;
  constructor(algorithm: unknown, options?: TransformOptions) {
    // The engine's `Hash`, which snapshots itself for `copy()`.
    super(_nativeCreateHash(algorithm) as NativeHash, options);
    this._algorithm = algorithm;
  }
  copy(options?: TransformOptions): Hash {
    if (this._done || this._flushed !== null) fail("ERR_CRYPTO_HASH_FINALIZED");
    const out = new Hash(this._algorithm, options);
    out._inner = this._inner.copy();
    out._length = this._length;
    return out;
  }
}

export class Hmac extends HashStream<HashState> {
  constructor(algorithm: unknown, key: unknown, options?: TransformOptions) {
    // The engine's `Hmac`; it has no `copy()`, like Node's.
    super(_nativeCreateHmac(algorithm, key) as HashState, options);
  }
}

export const createHash = (algorithm: unknown, options?: TransformOptions): Hash => new Hash(algorithm, options);

export const createHmac = (algorithm: unknown, key: unknown, options?: TransformOptions): Hmac =>
  new Hmac(algorithm, key, options);

// RFC 7914 scrypt using the engine's native HMAC-SHA256 PBKDF2 for the initial
// and final passes and typed-array Salsa20/8 ROMix for the memory-hard core.
const _SCRYPT_DEFAULT_N = 16384;
const _SCRYPT_DEFAULT_R = 8;
const _SCRYPT_DEFAULT_P = 1;
const _SCRYPT_DEFAULT_MAXMEM = 32 * 1024 * 1024;

const _scryptBytes = (value: unknown, name: string): Buffer => {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return fail("ERR_INVALID_ARG_TYPE", `${name} must be a string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView`);
};

const _salsa208 = (b: Uint32Array): void => {
  let x0 = b[0], x1 = b[1], x2 = b[2], x3 = b[3];
  let x4 = b[4], x5 = b[5], x6 = b[6], x7 = b[7];
  let x8 = b[8], x9 = b[9], x10 = b[10], x11 = b[11];
  let x12 = b[12], x13 = b[13], x14 = b[14], x15 = b[15];
  let t: number;
  for (let i = 0; i < 8; i += 2) {
    t = (x0 + x12) | 0; x4 ^= (t << 7) | (t >>> 25);
    t = (x4 + x0) | 0; x8 ^= (t << 9) | (t >>> 23);
    t = (x8 + x4) | 0; x12 ^= (t << 13) | (t >>> 19);
    t = (x12 + x8) | 0; x0 ^= (t << 18) | (t >>> 14);
    t = (x5 + x1) | 0; x9 ^= (t << 7) | (t >>> 25);
    t = (x9 + x5) | 0; x13 ^= (t << 9) | (t >>> 23);
    t = (x13 + x9) | 0; x1 ^= (t << 13) | (t >>> 19);
    t = (x1 + x13) | 0; x5 ^= (t << 18) | (t >>> 14);
    t = (x10 + x6) | 0; x14 ^= (t << 7) | (t >>> 25);
    t = (x14 + x10) | 0; x2 ^= (t << 9) | (t >>> 23);
    t = (x2 + x14) | 0; x6 ^= (t << 13) | (t >>> 19);
    t = (x6 + x2) | 0; x10 ^= (t << 18) | (t >>> 14);
    t = (x15 + x11) | 0; x3 ^= (t << 7) | (t >>> 25);
    t = (x3 + x15) | 0; x7 ^= (t << 9) | (t >>> 23);
    t = (x7 + x3) | 0; x11 ^= (t << 13) | (t >>> 19);
    t = (x11 + x7) | 0; x15 ^= (t << 18) | (t >>> 14);
    t = (x0 + x3) | 0; x1 ^= (t << 7) | (t >>> 25);
    t = (x1 + x0) | 0; x2 ^= (t << 9) | (t >>> 23);
    t = (x2 + x1) | 0; x3 ^= (t << 13) | (t >>> 19);
    t = (x3 + x2) | 0; x0 ^= (t << 18) | (t >>> 14);
    t = (x5 + x4) | 0; x6 ^= (t << 7) | (t >>> 25);
    t = (x6 + x5) | 0; x7 ^= (t << 9) | (t >>> 23);
    t = (x7 + x6) | 0; x4 ^= (t << 13) | (t >>> 19);
    t = (x4 + x7) | 0; x5 ^= (t << 18) | (t >>> 14);
    t = (x10 + x9) | 0; x11 ^= (t << 7) | (t >>> 25);
    t = (x11 + x10) | 0; x8 ^= (t << 9) | (t >>> 23);
    t = (x8 + x11) | 0; x9 ^= (t << 13) | (t >>> 19);
    t = (x9 + x8) | 0; x10 ^= (t << 18) | (t >>> 14);
    t = (x15 + x14) | 0; x12 ^= (t << 7) | (t >>> 25);
    t = (x12 + x15) | 0; x13 ^= (t << 9) | (t >>> 23);
    t = (x13 + x12) | 0; x14 ^= (t << 13) | (t >>> 19);
    t = (x14 + x13) | 0; x15 ^= (t << 18) | (t >>> 14);
  }
  b[0] = (b[0] + x0) >>> 0; b[1] = (b[1] + x1) >>> 0; b[2] = (b[2] + x2) >>> 0; b[3] = (b[3] + x3) >>> 0;
  b[4] = (b[4] + x4) >>> 0; b[5] = (b[5] + x5) >>> 0; b[6] = (b[6] + x6) >>> 0; b[7] = (b[7] + x7) >>> 0;
  b[8] = (b[8] + x8) >>> 0; b[9] = (b[9] + x9) >>> 0; b[10] = (b[10] + x10) >>> 0; b[11] = (b[11] + x11) >>> 0;
  b[12] = (b[12] + x12) >>> 0; b[13] = (b[13] + x13) >>> 0; b[14] = (b[14] + x14) >>> 0; b[15] = (b[15] + x15) >>> 0;
};

const _blockMix = (src: Uint32Array, dst: Uint32Array, x: Uint32Array, r: number): void => {
  const words = 32 * r;
  for (let k = 0; k < 16; k++) x[k] = src[words - 16 + k];
  let even = 0;
  let odd = 16 * r;
  for (let i = 0; i < 2 * r; i++) {
    const off = i * 16;
    for (let k = 0; k < 16; k++) x[k] ^= src[off + k];
    _salsa208(x);
    const out = (i & 1) === 0 ? even : odd;
    for (let k = 0; k < 16; k++) dst[out + k] = x[k];
    if ((i & 1) === 0) even += 16;
    else odd += 16;
  }
};

const _roMix = (block: Uint32Array, r: number, n: number, v: Uint32Array, y: Uint32Array, x: Uint32Array): void => {
  const words = 32 * r;
  for (let i = 0; i < n; i++) {
    v.set(block, i * words);
    _blockMix(block, y, x, r);
    block.set(y);
  }
  const mask = n - 1;
  const last = words - 16;
  for (let i = 0; i < n; i++) {
    const j = (block[last] & mask) * words;
    for (let k = 0; k < words; k++) block[k] ^= v[j + k];
    _blockMix(block, y, x, r);
    block.set(y);
  }
};

const _parseScryptOptions = (options: unknown): { N: number; r: number; p: number; maxmem: number } => {
  const opts = (options ?? {}) as Record<string, unknown>;
  const N = Number(opts.N ?? opts.cost ?? _SCRYPT_DEFAULT_N);
  const r = Number(opts.r ?? opts.blockSize ?? _SCRYPT_DEFAULT_R);
  const p = Number(opts.p ?? opts.parallelization ?? _SCRYPT_DEFAULT_P);
  const maxmem = Number(opts.maxmem ?? _SCRYPT_DEFAULT_MAXMEM);
  if (!Number.isInteger(N) || N < 2 || (N & (N - 1)) !== 0 || !Number.isInteger(r) || r < 1 || !Number.isInteger(p) || p < 1) {
    fail("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", "Invalid scrypt params");
  }
  if (!Number.isFinite(maxmem) || maxmem < 0 || 128 * N * r > maxmem) {
    fail("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", "Invalid scrypt params: memory limit exceeded");
  }
  return { N, r, p, maxmem };
};

export const scryptSync = (password: unknown, salt: unknown, keylen: unknown, options?: unknown): Buffer => {
  const pw = _scryptBytes(password, "password");
  const st = _scryptBytes(salt, "salt");
  const len = Number(keylen);
  if (!Number.isInteger(len) || len < 0) outOfRange("keylen", "an integer >= 0", keylen);
  const { N, r, p } = _parseScryptOptions(options);
  if (len === 0) return Buffer.alloc(0);
  const blockBytes = 128 * r;
  const b = _native.pbkdf2Sync(pw, st, 1, p * blockBytes, "sha256");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const words = 32 * r;
  const v = new Uint32Array(N * words);
  const block = new Uint32Array(words);
  const y = new Uint32Array(words);
  const x = new Uint32Array(16);
  for (let i = 0; i < p; i++) {
    const base = i * blockBytes;
    for (let k = 0; k < words; k++) block[k] = dv.getUint32(base + k * 4, true);
    _roMix(block, r, N, v, y, x);
    for (let k = 0; k < words; k++) dv.setUint32(base + k * 4, block[k], true);
  }
  return _native.pbkdf2Sync(pw, b, 1, len, "sha256");
};

export const scrypt = (
  password: unknown,
  salt: unknown,
  keylen: unknown,
  optionsOrCallback?: unknown,
  maybeCallback?: unknown,
): void => {
  let options: unknown;
  let callback: unknown;
  if (typeof optionsOrCallback === "function") {
    callback = optionsOrCallback;
  } else {
    options = optionsOrCallback;
    callback = maybeCallback;
  }
  if (typeof callback !== "function") fail("ERR_INVALID_ARG_TYPE", "callback must be a function");
  const cb = callback as (error: Error | null, key?: Buffer) => void;
  let derived: Buffer;
  try {
    derived = scryptSync(password, salt, keylen, options);
  } catch (error) {
    nextTick(() => cb(error as Error));
    return;
  }
  nextTick(() => cb(null, derived));
};

export const {
  hash, randomBytes, pseudoRandomBytes, randomUUID, randomUUIDv7, getRandomValues,
  randomInt, randomFill, randomFillSync, timingSafeEqual, pbkdf2, pbkdf2Sync, hkdf, hkdfSync,
  webcrypto, subtle, KeyObject, PublicKeyObject, PrivateKeyObject,
  SecretKeyObject, X509Certificate, Certificate, Cipher, Cipheriv, Decipher, Decipheriv,
  DiffieHellman, DiffieHellmanGroup, ECDH, Sign, Verify, getHashes, getCiphers, getCurves,
  getCipherInfo, fips, getFips, setFips, secureHeapUsed, setEngine, constants,
  createCipher, createCipheriv, createDecipher, createDecipheriv, createSign, createVerify,
  createECDH, createDiffieHellman, createDiffieHellmanGroup, getDiffieHellman, createSecretKey,
  createPublicKey, createPrivateKey, publicEncrypt, privateDecrypt, privateEncrypt, publicDecrypt,
  sign, verify, diffieHellman, checkPrime, checkPrimeSync, generatePrime, generatePrimeSync,
  generateKey, generateKeySync, generateKeyPair, generateKeyPairSync,
} = _native;

const _CryptoKey = CryptoKey;
export { _CryptoKey as CryptoKey };

export default Object.assign(_native, { createHash, createHmac, Hash, Hmac, scrypt, scryptSync });
