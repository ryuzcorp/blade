// Checks for `node:crypto`: hashes, HMACs, derivation, randomness and refusals.
import cryptoDefault from "node:crypto";
const { createHash, createHmac, hash, randomBytes, pseudoRandomBytes, randomUUID, getRandomValues, randomInt, randomFill, randomFillSync, timingSafeEqual, pbkdf2, pbkdf2Sync, hkdf, hkdfSync, webcrypto, subtle, Hash, Hmac, getHashes, getCiphers, getCurves, getCipherInfo, fips, getFips, secureHeapUsed, constants: cryptoConstants, createCipher, createCipheriv, createSign, scrypt, scryptSync, sign, verify, Certificate, KeyObject, X509Certificate, createSecretKey } = cryptoDefault;
const crypto = cryptoDefault;
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { Readable, Transform } from "node:stream";
const { CryptoKey } = globalThis;
import { assert, check, eq, same, throws, throwsCode } from "./helpers.js";

// Inserts an explicit PBKDF2 keyLength of 32 after the iteration count of an
// AES-256-CBC PBES2 envelope (RFC 8018 A.4), recomputing every enclosing length.
const spliceKeyLength = (envelope) => {
  const tlv = (off) => {
    let len = envelope[off + 1], head = 2;
    if (len >= 128) {
      const n = len - 128;
      len = 0;
      for (let i = 0; i < n; i++) len = 256 * len + envelope[off + 2 + i];
      head = 2 + n;
    }
    return { tag: envelope[off], head, len, end: off + head + len };
  };
  const kids = (t) => {
    const out = [];
    for (let p = off(t); p < t.end;) { const k = tlv(p); out.push(k); p = k.end; }
    return out;
  };
  const off = (t) => t.end - t.len;
  const outer = tlv(0);
  const params = kids(kids(outer)[0])[1];
  const kdfParams = kids(kids(params)[0])[1];
  const [salt, count] = kids(kdfParams);
  check(salt.tag === 4 && salt.len === 16 && count.tag === 2);
  const cut = count.end;
  const lenBytes = (l) => l < 128 ? [l] : l < 256 ? [129, l] : [130, l >> 8, l & 255];
  const build = (t) => {
    const raw = envelope.subarray(t.end - t.len - t.head, t.end);
    if (t.tag !== 48) return t.end === cut ? Buffer.concat([raw, Buffer.from([2, 1, 32])]) : raw;
    const parts = kids(t).map(build);
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([48, ...lenBytes(body.length)]), body]);
  };
  return build(outer);
};

export const checks = [
  ["encrypted private keys, cipher names and PBES2 parameters", async () => {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    // Cipher names are case-insensitive, as in Node.
    for (const format of ["pem", "der"]) {
      const key = privateKey.export({ format, type: "pkcs8", cipher: "AES-256-CBC", passphrase: "secret" });
      const restored = crypto.createPrivateKey({ key, format, type: "pkcs8", passphrase: "secret" });
      check(restored.asymmetricKeyType === "rsa");
      await throws(() => crypto.createPrivateKey({ key, format, type: "pkcs8", passphrase: "wrong" }), Error);
    }
    // A passphrase without a cipher never exports an unencrypted key.
    for (const format of ["pem", "der"]) {
      await throws(() => privateKey.export({ format, type: "pkcs8", passphrase: "secret" }), Error);
    }
    await throws(() => privateKey.export({ format: "pem", type: "pkcs8", cipher: "", passphrase: "secret" }), Error);
    // The optional PBKDF2 keyLength (RFC 8018 A.4) decrypts like its absence.
    const sealed = privateKey.export({ format: "der", type: "pkcs8", cipher: "aes-256-cbc", passphrase: "secret" });
    const keyed = spliceKeyLength(sealed);
    const restored = crypto.createPrivateKey({ key: keyed, format: "der", type: "pkcs8", passphrase: "secret" });
    check(restored.asymmetricKeyType === "rsa");
    await throws(() => crypto.createPrivateKey({ key: keyed, format: "der", type: "pkcs8", passphrase: "wrong" }), Error);
  }],
  ["encrypted private keys", async () => {
    const data = Buffer.from("encrypted key round trip");
    for (const [kind, opts, hash] of [
      ["rsa", { modulusLength: 2048 }, "sha256"],
      ["ec", { namedCurve: "prime256v1" }, "sha256"],
      ["ed25519", {}, null],
    ]) {
      const { publicKey, privateKey } = crypto.generateKeyPairSync(kind, opts);
      for (const format of ["pem", "der"]) {
        const key = privateKey.export({ format, type: "pkcs8", cipher: "aes-256-cbc", passphrase: "secret" });
        const restored = crypto.createPrivateKey({ key, format, type: "pkcs8", passphrase: "secret" });
        check(verify(hash, data, publicKey, sign(hash, data, restored)));
        await throws(() => crypto.createPrivateKey({ key, format, type: "pkcs8", passphrase: "wrong" }), Error);
        await throws(() => crypto.createPrivateKey({ key, format, type: "pkcs8" }), Error);
      }
      if (kind === "rsa") {
        const type = "pkcs1";
        const key = privateKey.export({ format: "pem", type, cipher: "aes-128-cbc", passphrase: "secret" });
        const restored = crypto.createPrivateKey({ key, passphrase: "secret" });
        check(verify(hash, data, publicKey, sign(hash, data, restored)));
        await throws(() => crypto.createPrivateKey({ key, passphrase: "wrong" }), Error);
      }
      if (kind === "ed25519") {
        const encoding = { format: "pem", type: "pkcs8", cipher: "aes-128-cbc", passphrase: "secret" };
        const generated = await new Promise((resolve, reject) => crypto.generateKeyPair(kind,
          { privateKeyEncoding: encoding }, (error, publicKey, privateKey) => error ? reject(error) : resolve({ publicKey, privateKey })));
        const restored = crypto.createPrivateKey({ key: generated.privateKey, passphrase: "secret" });
        check(verify(hash, data, generated.publicKey, sign(hash, data, restored)));
      }
    }
  }],
  ["encrypted private keys, edge cases", async () => {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sealed = privateKey.export({ format: "der", type: "pkcs8", cipher: "aes-256-cbc", passphrase: "secret" });
    // An empty password decrypts to nothing: every runtime refuses it.
    await throws(() => crypto.createPrivateKey({ key: sealed, format: "der", type: "pkcs8", passphrase: "" }), Error);
    // Truncated inputs never import, in either encoding.
    await throws(() => crypto.createPrivateKey({ key: sealed.subarray(0, 40), format: "der", type: "pkcs8", passphrase: "secret" }), Error);
    const pem = privateKey.export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase: "secret" }).split("\n");
    const cut = pem.slice(0, 3).join("\n") + "\n-----END ENCRYPTED PRIVATE KEY-----\n";
    await throws(() => crypto.createPrivateKey({ key: cut, passphrase: "secret" }), Error);
    // PKCS#8 v1 (PBES1) is not AES-CBC PBES2. The envelope below is well-formed
    // (pbeWithMD5AndDES-CBC) but wraps random bytes, so no runtime can import it.
    const seq = (...items) => {
      const body = Buffer.concat(items);
      return Buffer.concat([Buffer.from([0x30, body.length]), body]);
    };
    const v1 = seq(seq(Buffer.from("06092a864886f70d010503", "hex"),
      seq(Buffer.concat([Buffer.from([0x04, 0x08]), randomBytes(8)]), Buffer.from([0x02, 0x02, 0x08, 0x00]))),
      Buffer.concat([Buffer.from([0x04, 0x40]), randomBytes(64)]));
    const v1pem = "-----BEGIN ENCRYPTED PRIVATE KEY-----\n" + v1.toString("base64").match(/.{1,64}/g).join("\n") + "\n-----END ENCRYPTED PRIVATE KEY-----\n";
    await throws(() => crypto.createPrivateKey({ key: v1, format: "der", type: "pkcs8", passphrase: "secret" }), Error);
    await throws(() => crypto.createPrivateKey({ key: v1pem, passphrase: "secret" }), Error);
  }],
  ["asymmetric keys, encodings and signatures", async () => {
    for (const [kind, opts, hash] of [
      ["rsa", { modulusLength: 2048 }, "sha256"], ["ec", { namedCurve: "prime256v1" }, "sha256"],
      ["ec", { namedCurve: "secp384r1" }, "sha384"], ["ec", { namedCurve: "secp521r1" }, "sha512"],
      ["ed25519", {}, null],
    ]) {
      const { publicKey, privateKey } = crypto.generateKeyPairSync(kind, opts);
      check(publicKey instanceof KeyObject && privateKey instanceof KeyObject);
      check(publicKey.type === "public" && privateKey.type === "private" && publicKey.asymmetricKeyType === kind);
      const priv = crypto.createPrivateKey({ key: privateKey.export({ format: "jwk" }), format: "jwk" });
      if (kind === "rsa") {
        const hinted = { ...privateKey.export({ format: "jwk" }), alg: "PS256" };
        check(crypto.createPrivateKey({ key: hinted, format: "jwk" }).asymmetricKeyType === "rsa");
      }
      const pub = crypto.createPublicKey(priv);
      check(publicKey.equals(pub) && privateKey.equals(priv));
      const data = Buffer.from("sign this");
      const signed = sign(hash, data, priv);
      check(verify(hash, data, pub, signed) && !verify(hash, Buffer.from("other"), pub, signed));
      if (hash) {
        const encoded = createSign(hash).update("sign ").update("this").sign(priv, "base64");
        check(crypto.createVerify(hash).update(data).verify(pub, encoded, "base64"));
      }
      if (kind === "ec") {
        const secret = priv.export({ type: "pkcs8", format: "pem" });
        const open = pub.export({ type: "spki", format: "pem" });
        const raw = sign(hash, data, { key: secret, dsaEncoding: "ieee-p1363" });
        check(verify(hash, data, { key: open, dsaEncoding: "ieee-p1363" }, raw));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }],
  ["asynchronous key pairs and agreement", async () => {
    for (const [kind, opts, length] of [["ec", { namedCurve: "secp521r1" }, 66], ["x25519", {}, 32]]) {
      const a = await new Promise((resolve, reject) => crypto.generateKeyPair(kind, opts, (err, publicKey, privateKey) =>
        err ? reject(err) : resolve({ publicKey, privateKey })));
      const b = crypto.generateKeyPairSync(kind, opts);
      const ab = crypto.diffieHellman({ privateKey: a.privateKey, publicKey: b.publicKey });
      const ba = crypto.diffieHellman({ privateKey: b.privateKey, publicKey: a.publicKey });
      check(ab.length === length && ab.equals(ba));
    }
  }],
  ["sha2 vectors", () => {
    eq(createHash("sha256").update("a").update("b").digest("hex"), "fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603");
    eq(createHash("sha256").update("ab").digest("hex"), "fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603");
    eq(createHash("sha1").update("abc").digest("hex"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    eq(createHash("sha384").update("abc").digest("base64").slice(0, 8), "ywB1P0Wj");
    eq(createHash("sha512").update("").digest("hex").slice(0, 16), "cf83e1357eefb8bd");
    eq(createHash("md5").update("a").digest("hex"), "0cc175b9c0f1b6a831c399e269772661");
    assert(createHash("sha256").digest() instanceof Buffer);
    assert(createHash("sha256") instanceof Hash);
  }],
  ["hmac vectors", () => {
    eq(createHmac("sha256", "k").update("v").digest("hex"), "c5d4be1992d50d3b41f9a21292fc67a28a1486fc64a0517d37f9af847e0732de");
    eq(createHmac("sha256", "key").update("The quick brown fox jumps over the lazy dog").digest("base64"), "97yD9DBThCSxMpjmqm+xQ+9NWaFJRhdZl0edvC0aPNg=");
    assert(createHmac("sha1", Buffer.from("k")) instanceof Hmac);
  }],
  ["hash lifecycle", () => {
    const h = createHash("sha256");
    h.update("x");
    const copy = h.copy();
    h.update("y");
    eq(copy.digest("hex"), createHash("sha256").update("x").digest("hex"));
    assert(typeof h.digest === "function");
    const done = createHash("sha256").update("a");
    done.digest();
    throwsCode(() => done.update("b"), "ERR_CRYPTO_HASH_FINALIZED");
    throwsCode(() => done.digest(), "ERR_CRYPTO_HASH_FINALIZED");
    throwsCode(() => done.copy(), "ERR_CRYPTO_HASH_FINALIZED");
    assert(createHash("sha256").update("a").digest("hex").length === 64);
  }],
  ["hashes as streams", async () => {
    const one = (data) => createHash("sha256").update(data).digest("hex");
    const piped = async (input) => {
      const hash = createHash("sha256");
      check(hash instanceof Transform);
      const chunks = [];
      for (let i = 0; i < input.length; i += 4096) chunks.push(input.slice(i, i + 4096));
      Readable.from(chunks).pipe(hash);
      await once(hash, "finish");
      return hash.digest("hex");
    };
    eq(await piped(""), one(""));
    eq(await piped("ab"), one("ab"));
    eq(await piped("x".repeat(70000)), one("x".repeat(70000)));
    // The readable side answers the digest too.
    const hash = createHash("sha256");
    const seen = [];
    hash.on("data", (chunk) => seen.push(chunk));
    Readable.from(["a", "b"]).pipe(hash);
    await once(hash, "end");
    eq(Buffer.concat(seen).toString("hex"), one("ab"));
    // Once is enough: the digest after the stream ends can be taken only once.
    // A failed `update()` after the end stays out of this file: on Node it
    // leaves the OpenSSL error queue behind, and a later check that asserts
    // an unrelated error message sees that stale error instead.
    const done = createHash("sha256");
    Readable.from(["ab"]).pipe(done);
    await once(done, "finish");
    eq(done.digest("hex"), one("ab"));
    throwsCode(() => done.digest("hex"), "ERR_CRYPTO_HASH_FINALIZED");
  }],
  ["hash streams hash every chunk boundary", async () => {
    const data = "abcdefgh".repeat(2000);
    const expected = createHash("sha256").update(data).digest("hex");
    for (const size of [1, 7]) {
      const chunks = [];
      for (let i = 0; i < data.length; i += size) chunks.push(data.slice(i, i + size));
      const hash = createHash("sha256");
      Readable.from(chunks).pipe(hash);
      await once(hash, "finish");
      eq(hash.digest("hex"), expected);
    }
  }],
  ["hash streams take writes and an end", async () => {
    const hash = createHash("sha256");
    hash.write("a");
    hash.end("b");
    await once(hash, "finish");
    eq(hash.digest("hex"), createHash("sha256").update("ab").digest("hex"));
    throwsCode(() => hash.digest("hex"), "ERR_CRYPTO_HASH_FINALIZED");
  }],
  ["hmacs as streams", async () => {
    // The readable side answers the digest on every runtime; `digest()`
    // after the stream ends is Node's empty string but workerd's digest.
    const expected = createHmac("sha256", "key").update("ab").digest("hex");
    const hmac = createHmac("sha256", "key");
    check(hmac instanceof Transform);
    const seen = [];
    hmac.on("data", (chunk) => seen.push(chunk));
    Readable.from(["a", "b"]).pipe(hmac);
    await once(hmac, "end");
    eq(Buffer.concat(seen).toString("hex"), expected);
  }],
  ["hash refuses", async () => {
    await throws(() => createHash("sha999"), Error, "Digest method not supported");
    await throwsCode(() => createHash(), "ERR_INVALID_ARG_TYPE");
    await throwsCode(() => createHmac("sha256"), "ERR_INVALID_ARG_TYPE");
  }],
  ["pbkdf2 vectors", () => {
    eq(pbkdf2Sync("password", "salt", 1, 32, "sha256").toString("hex").slice(0, 16), "120fb6cffcf8b32c");
    eq(pbkdf2Sync("p", "s", 1, 16, "sha1").length, 16);
    return new Promise((resolve, reject) => {
      pbkdf2("password", "salt", 1, 16, "sha256", (e, key) => {
        if (e) reject(e);
        else {
          eq(key.length, 16);
          eq(key.toString("hex"), pbkdf2Sync("password", "salt", 1, 16, "sha256").toString("hex"));
          resolve();
        }
      });
    });
  }],
  ["hkdf vectors", () => {
    eq(Buffer.from(hkdfSync("sha256", "s", "a", "i", 16)).toString("hex"), "c1501c18eb8cca5ce406739ee2e611cd");
    eq(hkdfSync("sha256", "s", "", "", 16).byteLength, 16);
    return new Promise((resolve, reject) => {
      hkdf("sha256", "s", "a", "i", 16, (e, key) => {
        if (e) reject(e);
        else {
          eq(Buffer.from(key).toString("hex"), "c1501c18eb8cca5ce406739ee2e611cd");
          resolve();
        }
      });
    });
  }],
  ["randomness", () => {
    eq(randomBytes(0).length, 0);
    eq(randomBytes(16).length, 16);
    assert(pseudoRandomBytes(4).length === 4);
    const u = randomUUID();
    eq(u.length, 36);
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(u));
    const view = new Uint8Array(4);
    assert(getRandomValues(view) === view);
    const n = randomInt(10);
    assert(n >= 0 && n < 10);
    const m = randomInt(5, 8);
    assert(m >= 5 && m < 8);
    return new Promise((resolve, reject) => {
      randomInt(3, (e, v) => {
        if (e) reject(e);
        else {
          assert(v >= 0 && v < 3);
          randomBytes(4, (e2, b) => {
            if (e2) reject(e2);
            else {
              eq(b.length, 4);
              resolve();
            }
          });
        }
      });
    });
  }],
  ["randomFill", () => {
    const b = Buffer.alloc(8);
    eq(randomFillSync(b).length, 8);
    const half = randomFillSync(b, 2, 4);
    assert(half.length === 4 || half === b);
    const ab = new ArrayBuffer(8);
    eq(randomFillSync(ab).byteLength, 8);
    return new Promise((resolve, reject) => {
      randomFill(Buffer.alloc(4), (e, out) => {
        if (e) reject(e);
        else {
          eq(out.length, 4);
          resolve();
        }
      });
    });
  }],
  ["timingSafeEqual", () => {
    assert(timingSafeEqual(Buffer.from([1, 2]), Buffer.from([1, 2])) === true);
    assert(timingSafeEqual(Buffer.from([1, 2]), Buffer.from([1, 3])) === false);
    throws(() => timingSafeEqual(Buffer.from([1]), Buffer.from([1, 2])), Error, "same byte length");
  }],
  ["webcrypto and subtle", () => {
    assert(webcrypto === globalThis.crypto);
    assert(subtle === webcrypto.subtle);
    assert(typeof subtle.digest === "function");
    assert(typeof CryptoKey === "function");
    eq(typeof crypto.subtle, "object");
  }],
  ["lists", () => {
    assert(getHashes().includes("sha256"));
    assert(getCiphers().includes("aes-128-cbc"));
    assert(getCurves().includes("secp256r1") || getCurves().includes("prime256v1"));
    assert(fips === 0 || fips === 1 || fips === true || fips === false);
    eq(getFips(), fips);
    eq(secureHeapUsed().total, 0);
    eq(secureHeapUsed().used, 0);
  }],
  ["refusals name themselves", async () => {
    // Present means right or refused with its own name; missing (Node's
    // createCipher) is fine too. Workerd implements some of these.
    const namedOrWorking = async (name, run) => {
      try {
        await run();
      } catch (e) {
        check(String(e && e.message).includes(name));
      }
    };
    const maybe = async (name, fn, run) => {
      if (typeof fn !== "function") return;
      try {
        await run();
      } catch (e) {
        // A real implementation validates its own way; a refusal names itself.
        if (e && e.code === "ERR_METHOD_NOT_IMPLEMENTED") check(String(e && e.message).includes(name));
      }
    };
    await maybe("createCipher", createCipher, () => createCipher("aes-256-cbc", "k"));
    await maybe("createCipheriv", createCipheriv, () => createCipheriv("aes-256-cbc", Buffer.alloc(16), Buffer.alloc(16)));
    await maybe("createSign", createSign, () => createSign("rsa"));
    await maybe("sign", sign, () => sign(Buffer.alloc(1)));
    await maybe("verify", verify, () => verify(Buffer.alloc(1)));
    await maybe("getCipherInfo", getCipherInfo, () => getCipherInfo("aes-128-cbc"));
    await maybe("Certificate", Certificate, () => new Certificate());
    await maybe("KeyObject", KeyObject, () => new KeyObject());
    await throws(() => new X509Certificate("x"), Error);
    if (typeof crypto.Cipher === "function") {
      try {
        new crypto.Cipher();
      } catch (e) {
        if (e && e.code === "ERR_METHOD_NOT_IMPLEMENTED") check(String(e && e.message).includes("Cipher"));
      }
    }
  }],
  ["secret keys", async () => {
    const key = createSecretKey(Buffer.from("secret"));
    check(key instanceof KeyObject && key.type === "secret" && key.symmetricKeySize === 6);
    check(createHmac("sha256", key).update("a").digest("hex") === createHmac("sha256", "secret").update("a").digest("hex"));
    check(key.export().toString() === "secret" && key.export({ format: "jwk" }).k === "c2VjcmV0");
    check(key.equals(createSecretKey(Buffer.from("secret"))) && !key.equals(createSecretKey(Buffer.from("other!"))));
    check(!JSON.stringify(key).includes("ecret\""), "the bytes do not show");
    await throws(() => createSecretKey(5), TypeError);
  }],
  ["scrypt RFC 7914 vectors", async () => {
    const empty = scryptSync("", "", 64, { N: 16, r: 1, p: 1 });
    eq(empty.toString("hex"), "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906");
    const nacl = await new Promise((resolve, reject) => {
      scrypt("password", "NaCl", 64, { N: 1024, r: 8, p: 16 }, (err, key) => err ? reject(err) : resolve(key));
    });
    eq(nacl.toString("hex"), "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640");
    throwsCode(() => scryptSync("p", "s", 16, { N: 3 }), "ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
    throwsCode(() => scryptSync("p", "s", 16, { N: 1024, r: 8, maxmem: 1024 }), "ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
  }],
];

export const meta = () => ({
  hashes: getHashes().length, ciphers: getCiphers().length, curves: getCurves(),
  heap: secureHeapUsed(), constantsKeys: Object.keys(cryptoConstants).length,
  fillView: (() => {
    const b = Buffer.alloc(8);
    const h = randomFillSync(b, 2, 4);
    return [h.length, h.byteOffset, h === b];
  })(),
});
