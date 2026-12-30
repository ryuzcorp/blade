// crypto.subtle against what another implementation made of the same keys and messages.
import vectors from "./vectors.js";
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { Readable } from "node:stream";

const { subtle } = crypto;
const utf8 = (text) => new TextEncoder().encode(text);
const bytes = (base64) => Uint8Array.fromBase64(base64);
const base64 = (data) => new Uint8Array(data).toBase64();
const MESSAGE = utf8("hello");

const equal = (got, want) => JSON.stringify(got) === JSON.stringify(want) ? "ok" : "got " + JSON.stringify(got);
// Finding the primes of a key takes a random time, and a turn has only a second.
const nextTurn = () => scheduler.wait(1);
// The names of what each of these throws.
const thrown = (...runs) => Promise.all(runs.map(async (run) => { try { await run(); } catch (e) { return e.name; } return "nothing"; }));
const flipped = (data, at) => { const copy = new Uint8Array(data).slice(); copy[at < 0 ? copy.length + at : at] ^= 1; return copy; };

const checks = {
  async "digests and HMACs"() {
    const got = [];
    for (const [hash] of vectors.sums) {
      const key = await subtle.importKey("raw", utf8("key"), { name: "HMAC", hash }, false, ["sign", "verify"]);
      const mac = await subtle.sign("HMAC", key, MESSAGE);
      if (!await subtle.verify("HMAC", key, mac, MESSAGE)) return hash + " is not verified";
      if (await subtle.verify("HMAC", key, flipped(mac, 0), MESSAGE)) return hash + " verifies another";
      if (await subtle.verify("HMAC", key, new Uint8Array(0), MESSAGE)) return hash + " verifies nothing";
      got.push([hash, base64(await subtle.digest(hash, MESSAGE)), base64(mac)]);
    }
    return equal(got, vectors.sums);
  },
  async "digests of no bytes, of a view and by MD5"() {
    return equal([
      new Uint8Array(await subtle.digest("sha-256", new ArrayBuffer(0))).toHex().slice(0, 8),
      new Uint8Array(await subtle.digest({ name: "MD5" }, utf8("xabcx").subarray(1, 4))).toHex(),
    ], ["e3b0c442", "900150983cd24fb0d6963f7d28e17f72"]);
  },
  async "HKDF and PBKDF2"() {
    const got = [];
    for (const [name, hash] of vectors.derived) {
      const key = await subtle.importKey("raw", utf8("password"), name, false, ["deriveBits"]);
      got.push([name, hash, base64(await subtle.deriveBits({ name, hash, salt: utf8("salt"), info: utf8("info"), iterations: 1000 }, key, 800))]);
    }
    return equal(got, vectors.derived);
  },
  async "keys derived from a password"() {
    const password = await subtle.importKey("raw", utf8("password"), "PBKDF2", false, ["deriveKey"]);
    const from = { name: "PBKDF2", hash: "SHA-256", salt: utf8("salt"), iterations: 100000 };
    const aes = await subtle.deriveKey(from, password, { name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const mac = await subtle.deriveKey({ ...from, iterations: 1 }, password, { name: "HMAC", hash: "SHA-512" }, true, ["sign"]);
    return equal([aes.algorithm.length, new Uint8Array(await subtle.exportKey("raw", aes)).length, mac.algorithm.length], [256, 32, 1024]);
  },
  async "AES-GCM"() {
    const key = await subtle.importKey("raw", new Uint8Array(32).fill(7), "AES-GCM", false, ["encrypt", "decrypt"]);
    const algorithm = { name: "AES-GCM", iv: new Uint8Array(12).fill(9), additionalData: utf8("extra") };
    const sealed = await subtle.encrypt(algorithm, key, MESSAGE);
    const open = await subtle.decrypt(algorithm, key, sealed);
    return equal([base64(sealed), base64(open), await thrown(
      () => subtle.decrypt(algorithm, key, flipped(sealed, -1)),
      () => subtle.decrypt({ ...algorithm, additionalData: utf8("other") }, key, sealed),
      () => subtle.decrypt(algorithm, key, new Uint8Array(3)),
      () => subtle.encrypt({ ...algorithm, iv: new Uint8Array(0) }, key, MESSAGE),
      () => subtle.encrypt({ ...algorithm, tagLength: 97 }, key, MESSAGE),
    )], [vectors.sealed, base64(MESSAGE), Array(5).fill("OperationError")]);
  },
  async "signatures, with keys in every format"() {
    for (const name of ["P-256", "P-384", "Ed25519"]) {
      const { alg, sig, pkcs8, spki, raw, jwk, signature } = vectors[name];
      const { d, ...open } = jwk;
      const publics = await Promise.all([["spki", bytes(spki)], ["raw", bytes(raw)], ["jwk", open]].map(([format, data]) =>
        subtle.importKey(format, data, alg, true, ["verify"])));
      const privates = await Promise.all([["pkcs8", bytes(pkcs8)], ["jwk", jwk]].map(([format, data]) =>
        subtle.importKey(format, data, alg, true, ["sign"])));
      const mine = await Promise.all(privates.map((key) => subtle.sign(sig, key, MESSAGE)));
      for (const key of publics) {
        for (const each of [bytes(signature), ...mine]) {
          if (!await subtle.verify(sig, key, each, MESSAGE)) return name + " is not verified";
          if (await subtle.verify(sig, key, flipped(each, 0), MESSAGE)) return name + " verifies another signature";
          if (await subtle.verify(sig, key, each, utf8("bye"))) return name + " verifies another message";
        }
        for (const bad of [new Uint8Array(0), new Uint8Array(64), new Uint8Array(96), new Uint8Array(200).fill(255)]) {
          if (await subtle.verify(sig, key, bad, MESSAGE)) return name + " verifies nonsense";
        }
      }
      if (base64(await subtle.exportKey("raw", publics[0])) !== raw) return name + " changed the raw key";
      const exported = await subtle.exportKey("jwk", privates[0]);
      for (const field of ["kty", "crv", "x", "y", "d"]) if (exported[field] !== jwk[field]) return name + " changed " + field;
    }
    return "ok";
  },
  async "signatures whose numbers are short or start high"() {
    const { alg, sig, pkcs8, spki } = vectors["P-256"];
    const secret = await subtle.importKey("pkcs8", bytes(pkcs8), alg, false, ["sign"]);
    const open = await subtle.importKey("spki", bytes(spki), alg, false, ["verify"]);
    let short = 0;
    for (let i = 0; i < 400; i++) {
      const message = utf8("message " + i);
      const made = new Uint8Array(await subtle.sign(sig, secret, message));
      if (made.length !== 64 || !await subtle.verify(sig, open, made, message)) return "fails for message " + i;
      if (made[0] === 0 || made[32] === 0) short++;
    }
    return short > 0 ? "ok" : "none was short";
  },
  async "generated keys"() {
    const got = [];
    const curves = ["P-256", "P-384", "P-521"].map((namedCurve) => ({ name: "ECDSA", namedCurve }));
    for (const algorithm of ["Ed25519", ...curves]) {
      const { privateKey, publicKey } = await subtle.generateKey(algorithm, false, ["sign", "verify"]);
      const using = { name: algorithm.name ?? algorithm, hash: "SHA-384" };
      const signature = await subtle.sign(using, privateKey, MESSAGE);
      got.push(privateKey.usages[0], publicKey.usages[0], privateKey.extractable, await subtle.verify(using, publicKey, signature, MESSAGE));
    }
    const mac = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
    const aes = await subtle.generateKey({ name: "AES-GCM", length: 128 }, true, ["encrypt"]);
    got.push(mac.algorithm.length, aes.algorithm.length, (await subtle.exportKey("jwk", aes)).kty);
    const pair = ["sign", "verify", false, true];
    return equal(got, [...pair, ...pair, ...pair, ...pair, 512, 128, "oct"]);
  },
  async "RSA signatures"() {
    const { alg, sig, spki, jwk, signature } = vectors.RSA;
    const got = [];
    for (const [format, data] of [["spki", bytes(spki)], ["jwk", jwk]]) {
      const key = await subtle.importKey(format, data, alg, true, ["verify"]);
      got.push(await subtle.verify(sig, key, bytes(signature), MESSAGE), await subtle.verify(sig, key, flipped(bytes(signature), 9), MESSAGE),
        await subtle.verify(sig, key, new Uint8Array(3), MESSAGE), key.algorithm.modulusLength, (await subtle.exportKey("jwk", key)).n === jwk.n);
    }
    // An even modulus, a tiny one, and the exponent 1.
    const even = await subtle.importKey("jwk", { ...jwk, n: jwk.n.slice(0, -1) + "A" }, alg, true, ["verify"]);
    got.push(await subtle.verify(sig, even, bytes(signature), MESSAGE));
    got.push(...await thrown(...[{ n: "Aw" }, { e: "AQ" }].map((bad) => () => subtle.importKey("jwk", { ...jwk, ...bad }, alg, true, ["verify"]))));
    const each = [true, false, false, 2048, true];
    return equal(got, [...each, ...each, false, "NotSupportedError", "NotSupportedError"]);
  },
  async "new RSA keys"() {
    const rsa = { modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
    const got = [];
    for (const name of ["RSASSA-PKCS1-v1_5", "RSA-PSS"]) {
      const { privateKey, publicKey } = await subtle.generateKey({ ...rsa, name }, true, ["sign", "verify"]);
      await nextTurn();
      const again = await subtle.importKey("pkcs8", await subtle.exportKey("pkcs8", privateKey), { name, hash: "SHA-256" }, false, ["sign"]);
      const using = { name, saltLength: 32 }, signature = new Uint8Array(await subtle.sign(using, again, MESSAGE));
      got.push(signature.length, await subtle.verify(using, publicKey, signature, MESSAGE), await subtle.verify(using, publicKey, flipped(signature, 9), MESSAGE));
    }
    const { privateKey, publicKey } = await subtle.generateKey({ ...rsa, name: "RSA-OAEP" }, false, ["wrapKey", "unwrapKey"]);
    await nextTurn();
    const secret = await subtle.generateKey({ name: "AES-CBC", length: 192 }, true, ["encrypt"]), iv = new Uint8Array(16);
    const back = await subtle.unwrapKey("raw", await subtle.wrapKey("raw", secret, publicKey, "RSA-OAEP"), privateKey, "RSA-OAEP", "AES-CBC", false, ["decrypt"]);
    got.push(base64(await subtle.decrypt({ name: "AES-CBC", iv }, back, await subtle.encrypt({ name: "AES-CBC", iv }, secret, MESSAGE))));
    return equal(got, [256, true, false, 256, true, false, base64(MESSAGE)]);
  },
  async "refusals"() {
    const { alg, spki, pkcs8, jwk } = vectors["P-256"];
    const hmac = { name: "HMAC", hash: "SHA-256" };
    const key = await subtle.importKey("raw", utf8("key"), hmac, false, ["sign"]);
    const offCurve = bytes(vectors["P-256"].raw);
    offCurve[64] ^= 1;
    return equal(await thrown(
      () => subtle.digest("SHA-224", MESSAGE),
      () => subtle.digest("SHA-256", "text"),
      () => subtle.exportKey("raw", key),
      () => subtle.verify("HMAC", key, MESSAGE, MESSAGE),
      () => subtle.sign("Ed25519", key, MESSAGE),
      () => subtle.sign("HMAC", {}, MESSAGE),
      () => subtle.importKey("raw", MESSAGE, hmac, true, ["encrypt"]),
      () => subtle.importKey("raw", MESSAGE, hmac, true, []),
      () => subtle.importKey("raw", MESSAGE, "AES-CBC", true, ["encrypt"]),
      () => subtle.importKey("raw", MESSAGE, "AES-GCM", true, ["encrypt"]),
      () => subtle.importKey("raw", offCurve, alg, true, ["verify"]),
      () => subtle.importKey("spki", bytes(spki).subarray(0, 60), alg, true, ["verify"]),
      () => subtle.importKey("spki", bytes(vectors.RSA.spki), alg, true, ["verify"]),
      () => subtle.importKey("spki", new Uint8Array([48, 255, 1]), alg, true, ["verify"]),
      () => subtle.importKey("pkcs8", bytes(pkcs8), vectors["P-384"].alg, true, ["sign"]),
      () => subtle.importKey("jwk", { ...jwk, d: "A".repeat(43) }, alg, true, ["sign"]),
      () => subtle.importKey("jwk", { ...jwk, d: "*" }, alg, true, ["sign"]),
      () => subtle.generateKey({ name: "ECDSA", namedCurve: "P-512" }, true, ["sign"]),
      () => crypto.subtle.timingSafeEqual(MESSAGE, new Uint8Array(1)),
    ), ["NotSupportedError", "TypeError", "InvalidAccessError", "InvalidAccessError", "InvalidAccessError", "TypeError", "SyntaxError",
      "SyntaxError", "DataError", "DataError", "DataError", "DataError", "DataError", "DataError", "DataError", "DataError",
      "DataError", "NotSupportedError", "TypeError"]);
  },
  async "too much work for one call"() {
    const key = await subtle.importKey("raw", MESSAGE, "PBKDF2", false, ["deriveBits"]);
    const derive = (iterations, bits) => () => subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: MESSAGE, iterations }, key, bits);
    return equal(await thrown(derive(100001, 256), derive(100000, 1024), derive(0, 256), derive(1, 0), derive(1, 1e15), derive(1e300, 256)),
      ["NotSupportedError", "OperationError", "OperationError", "nothing", "TypeError", "TypeError"]);
  },
  async "timingSafeEqual"() {
    return equal([subtle.timingSafeEqual(MESSAGE, utf8("hello")), subtle.timingSafeEqual(MESSAGE, utf8("hellp"))], [true, false]);
  },
  async "node:crypto hashes pipe from a file"() {
    const dir = mkdtempSync("/tmp/hash-stream-");
    try {
      const data = "abcdefgh".repeat(20000);
      writeFileSync(dir + "/data", data);
      const expected = createHash("sha256").update(data).digest("hex");
      const hash = createHash("sha256");
      createReadStream(dir + "/data").pipe(hash);
      await once(hash, "finish");
      if (hash.digest("hex") !== expected) return "a file did not hash like its bytes";
      const empty = createHash("sha256");
      Readable.from([]).pipe(empty);
      await once(empty, "finish");
      if (empty.digest("hex") !== createHash("sha256").update("").digest("hex")) return "no bytes did not hash like no bytes";
      // After the end, but before the digest, nothing more goes in, and the
      // digest still answers. (The conformance file cannot check the throw:
      // on Node a failed update leaves the OpenSSL error queue behind, and a
      // later check that asserts an unrelated error message sees stale text.)
      const open = createHash("sha256");
      Readable.from(["ab"]).pipe(open);
      await once(open, "finish");
      try {
        open.update("x");
        return "an update after the end went in";
      } catch (e) {
        if (e.code !== "ERR_CRYPTO_HASH_FINALIZED") return "an update after the end threw " + e.code;
      }
      if (open.digest("hex") !== createHash("sha256").update("ab").digest("hex")) return "the refused update changed the digest";
      return "ok";
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  async "node:crypto hashes fail closed over 16 MiB"() {
    const codes = [];
    try {
      createHash("sha256").update(Buffer.alloc(17 * 1024 * 1024, 97));
      codes.push("nothing");
    } catch (e) {
      codes.push(e.code);
    }
    const hash = createHash("sha256");
    const errored = once(hash, "error").then(([error]) => error.code, () => "no-error-event");
    hash.write(Buffer.alloc(17 * 1024 * 1024, 97));
    // Without the cap no error ever comes; the wait bounds the failure.
    codes.push(await Promise.race([errored, scheduler.wait(10000).then(() => "nothing")]));
    return equal(codes, ["ERR_OUT_OF_RANGE", "ERR_OUT_OF_RANGE"]);
  },
  async "node:crypto hash copies keep the 16 MiB count"() {
    const hash = createHash("sha256");
    hash.update(Buffer.alloc(15 * 1024 * 1024, 97));
    const twin = hash.copy();
    try {
      twin.update(Buffer.alloc(2 * 1024 * 1024, 98));
      return "a copy hashed past the cap";
    } catch (error) {
      if (error.code !== "ERR_OUT_OF_RANGE") return "a copy threw " + error.code;
    }
    // The original still answers: the copy holds its own count and state.
    hash.update("tail");
    twin.update("tail");
    const want = createHash("sha256").update(Buffer.alloc(15 * 1024 * 1024, 97)).update("tail").digest("hex");
    if (hash.digest("hex") !== want) return "the original changed";
    if (twin.digest("hex") !== want) return "a copy diverged";
    return "ok";
  },
  async "8 MB"() {
    const data = new Uint8Array(8_000_000);
    const key = await subtle.importKey("raw", new Uint8Array(32), "AES-GCM", false, ["encrypt", "decrypt"]);
    const algorithm = { name: "AES-GCM", iv: new Uint8Array(12) };
    const sealed = await subtle.encrypt(algorithm, key, data);
    await nextTurn();
    const open = await subtle.decrypt(algorithm, key, sealed);
    await nextTurn();
    return equal(base64(await subtle.digest("SHA-256", open)), base64(await subtle.digest("SHA-256", data)));
  },
};

export default {
  async fetch() {
    const results = {};
    for (const [name, check] of Object.entries(checks)) {
      try { results[name] = await check(); } catch (e) { results[name] = String(e.stack ?? e); }
      await nextTurn();
    }
    return Response.json(results);
  },
};
