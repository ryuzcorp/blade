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
  generateKey, generateKeySync, generateKeyPair, generateKeyPairSync, scrypt, scryptSync,
} = _native;

const _CryptoKey = CryptoKey;
export { _CryptoKey as CryptoKey };

export default Object.assign(_native, { createHash, createHmac, Hash, Hmac });
