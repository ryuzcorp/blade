import mathMod from "./math.wasm";
import mathQuery from "./math.wasm?module";
import peerMod from "./peer.wasm";
import stateMod from "./state.wasm";
import hostileMod from "./hostile.wasm";
import simdMod from "./simd.wasm";
import simdPeerMod from "./simd_peer.wasm";

const ok = (cond, msg = "assertion failed") => (cond ? "ok" : msg);
const eq = (a, b) => (Object.is(a, b) ? "ok" : `got ${String(a)}, want ${String(b)}`);
const check = (fn) => {
  try { return fn(); } catch (e) { return `${e?.name}: ${e?.message}`; }
};

export class WasmState {
  constructor(ctx) {
    this.ctx = ctx;
    this.inst = new WebAssembly.Instance(stateMod);
    this.inst.exports.mem.grow(1);
    this.inst.exports.write(65536, 11);
    this.inst.exports.write(65540, 31);
    this.view = new Uint8Array(this.inst.exports.mem.buffer);
    this.inc = () => this.inst.exports.inc();
    this.inst.exports.write(16, 123456);
    this.view[100] = 42;
    this.inst.exports.inc();
    this.simd = new WebAssembly.Instance(simdMod);
    this.simd.exports.bump();
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/after") {
      const mem = new Uint8Array(this.inst.exports.mem.buffer);
      return Response.json({
        global: eq(this.inst.exports.count.value, 2),
        memWord: eq(this.inst.exports.read(16), 123456),
        memByte: eq(mem[100], 42),
        grown: eq(this.inst.exports.pair(65536), 42),
        closure: eq(this.inc(), 3),
        table: eq(this.inst.exports.call0(), 4),
        simdLane0: eq(this.simd.exports.lane(0), 11),
        simdLane3: eq(this.simd.exports.lane(3), 10004),
        simdAfter: eq(this.simd.exports.after(), 99),
      });
    }
    return Response.json({ created: "ok" });
  }
}

// Makes objects until a collection has taken one, and then some to take its place.
const churn = () => {
  const gone = new WeakRef({});
  let junk = [];
  while (gone.deref() !== undefined) { junk.push({ junk: 1 }); if (junk.length > 1000) junk = []; }
  for (let i = 0; i < 5000; i++) junk.push({ junk: 2 }, () => ({ from: "junk" }));
  return junk;
};

const hostile = {
  "imports from getters outlive a collection": () => {
    const kept = [];
    const env = { get first() { return () => 11; }, get second() { kept.push(churn()); return () => ({ from: "second" }); } };
    const { exports } = new WebAssembly.Instance(hostileMod, { env });
    kept.push(churn());
    return eq(exports.pass().from, "second");
  },
  "exports outlive a collection in the start function": () => {
    let junk = null;
    const { exports } = new WebAssembly.Instance(hostileMod, { env: { first: () => { junk = churn(); return 1; }, second: () => null } });
    return eq(Object.keys(exports).join(), "tbl,spin,spin_table,fill,pass,grow") && ok(junk !== null);
  },
  "tables count as memory": () => {
    const kept = [];
    try { for (let i = 0; i < 60; i++) kept.push(new WebAssembly.Table({ element: "anyfunc", initial: 900000 })); return "nothing stopped it"; } catch (e) { return ok(e instanceof RangeError, String(e)); }
  },
  "one instruction may cost more than the fuel between two checks": () =>
    eq(new WebAssembly.Instance(hostileMod, { env: { first: () => 1, second: () => null } }).exports.fill(), 7),
  "memories that are gone make room": () => {
    for (let i = 0; i < 40; i++) {
      new WebAssembly.Memory({ initial: 256 });
      for (let k = 0; k < 5000; k++); // Long enough for a collection to come by.
    }
    return "ok";
  },
  "an exported function keeps its instance": () => {
    const { fill } = new WebAssembly.Instance(hostileMod, { env: { first: () => 1, second: () => null } }).exports;
    const kept = churn();
    return eq(fill(), 7) && ok(kept.length > 0);
  },
  "a table that grows counts as memory": () => {
    const env = { first: () => 1, second: () => null };
    const kept = [];
    const { exports } = new WebAssembly.Instance(hostileMod, { env });
    kept.push(new WebAssembly.Memory({ initial: 960 }));
    return eq([exports.grow(100), exports.grow(900000)].join(), "1,-1");
  },
};
const spin = (path) => {
  const inner = new WebAssembly.Instance(stateMod).exports;
  const first = path === "/spin-js" ? Math.max : inner.inc;
  const { exports } = new WebAssembly.Instance(hostileMod, { env: { first, second: () => null } });
  exports.tbl.set(0, inner.inc);
  if (path === "/spin-table") exports.spin_table(); else exports.spin();
  return new Response("ended");
};

const runChecks = async (env) => {
  const out = {};
  out.moduleIdentity = ok(mathMod instanceof WebAssembly.Module && mathMod === mathQuery, "query variant differs");
  out.moduleExports = check(() => {
    const exps = WebAssembly.Module.exports(mathMod);
    return ok(exps.some((e) => e.name === "add" && e.kind === "function") && exps.some((e) => e.name === "mem" && e.kind === "memory"));
  });
  out.moduleImports = check(() => {
    const imps = WebAssembly.Module.imports(mathMod);
    return ok(imps.some((i) => i.module === "env" && i.name === "cb" && i.kind === "function"));
  });
  out.customSections = check(() => {
    const secs = WebAssembly.Module.customSections(mathMod, "note");
    return eq(new TextDecoder().decode(new Uint8Array(secs[0])), "blade-wasm");
  });
  out.compileBlocked = check(() => {
    const b = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
    try { new WebAssembly.Module(b); return "did not throw"; } catch (e) {
      return ok(e instanceof WebAssembly.CompileError && e.message.includes("disallowed"), e.message);
    }
  });
  out.validate = check(() => eq(WebAssembly.validate(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])), true));
  out.validateBad = check(() => eq(WebAssembly.validate(new Uint8Array([1, 2, 3])), false));

  const gImp = new WebAssembly.Global({ value: "i32", mutable: true }, 5);
  const gConst = new WebAssembly.Global({ value: "i32", mutable: false }, 3);
  const thrown = new Error("js-boom");
  const imports = {
    env: {
      cb: (x) => x * 2,
      multi: (x) => {
        if (x === 0) return [1];
        if (x === 1) return new Set([1, 2, 3]);
        let at = 0;
        return x < 10 ? { [Symbol.iterator]() { return this; }, next: () => ({ done: at === 2, value: x + ++at }) } : [x + 1, x + 2];
      },
      boom: () => { throw thrown; },
      g_imp: gImp,
      g_const: gConst,
    },
  };
  const inst = new WebAssembly.Instance(mathMod, imports);
  const ex = inst.exports;
  out.exportsFrozen = ok(Object.isFrozen(ex) && Object.getPrototypeOf(ex) === null, "exports not frozen null-proto");
  out.exportIdentity = ok(ex.add === ex.add && ex.tbl.get(0) === ex.add, "export identity mismatch");
  out.numbers = check(() => {
    if (ex.add(19, 23) !== 42) return "add failed";
    if (ex.i64_inc(9007199254740992n) !== 9007199254740993n) return "i64 failed";
    if (ex.f32_id(1.1) !== Math.fround(1.1)) return "f32 rounding failed";
    if (ex.f64_id(3.5) !== 3.5) return "f64 failed";
    const sw = ex.swap(7, 9);
    if (!Array.isArray(sw) || sw[0] !== 9 || sw[1] !== 7) return "multi-value failed";
    return "ok";
  });
  out.globals = check(() => {
    if (ex.bump_globals(4) !== 26) return "bump failed";
    if (gImp.value !== 9) return `gImp=${gImp.value}`;
    if (ex.g_exp.value !== 14) return `gExp=${ex.g_exp.value}`;
    gImp.value = 100;
    if (ex.get_g_imp() !== 100) return "gImp sync-in failed";
    return "ok";
  });
  out.reenter = check(() => {
    const nested = new WebAssembly.Instance(mathMod, {
      env: { ...imports.env, cb: (x) => nested.exports.add(x, 1) },
    });
    return eq(nested.exports.recurse_js(40), 42);
  });
  out.callbacks = check(() => {
    if (ex.call_cb(21) !== 42) return "cb failed";
    const mv = ex.call_multi(10);
    if (!Array.isArray(mv) || mv[0] !== 11 || mv[1] !== 12) return "multi import failed";
    if (String(ex.call_multi(5)) !== "6,7") return "multi import of an iterator failed";
    for (const x of [0, 1]) try { ex.call_multi(x); return "wrong length did not throw"; } catch (e) {
      if (!(e instanceof TypeError)) return `wrong length: ${e}`;
    }
    try { ex.call_boom(); return "boom did not throw"; } catch (e) {
      if (e !== thrown) return "exception identity changed";
    }
    return "ok";
  });
  out.memory = check(() => {
    const oldBuf = ex.mem.buffer;
    const dec = new TextDecoder().decode(new Uint8Array(oldBuf, 0, 5));
    if (dec !== "hello") return `data=${dec}`;
    ex.store_i32(16, 0x123456);
    if (ex.load_i32(16) !== 0x123456) return "store/load failed";
    const prev = ex.grow(1);
    if (prev !== 1 || ex.mem_size() !== 2) return `grow=${prev}`;
    if (oldBuf.byteLength !== 0) return `oldBuf not detached: ${oldBuf.byteLength}`;
    if (ex.load_i32(16) !== 0x123456) return "data lost after grow";
    // Grow far beyond 64 MB heap limit: must return -1 cleanly, not kill the object.
    if (ex.grow(1500) !== -1) return "expected -1 on OOM grow";
    if (ex.mem_size() !== 2) return "size changed after failed grow";
    return "ok";
  });
  out.externref = check(() => {
    const obj = { tag: "kept" };
    if (ex.ext_roundtrip(obj) !== obj) return "roundtrip failed";
    if (ex.ext_is_null(null) !== 1) return "null should be null";
    if (ex.ext_is_null(undefined) !== 0) return "undefined should not be null";
    if (ex.ext_null() !== null) return "ext_null not null";
    ex.ext_tbl_set(0, obj);
    if (ex.ext_tbl_get(0) !== obj) return "ext table failed";
    return "ok";
  });
  out.crossInstance = check(() => {
    const peer = new WebAssembly.Instance(peerMod, { env: { fn_wasm: ex.add, tbl: ex.tbl } });
    if (peer.exports.call_wasm_imp(10, 32) !== 42) return "direct wasm import failed";
    if (peer.exports.call_foreign(0, 6, 7) !== 13) return "foreign call add failed";
    if (ex.call_table(2, 6, 7) !== 42) return "foreign call mul failed";
    try { peer.exports.call_foreign_bad(0, 5); return "mismatch did not trap"; } catch (e) {
      if (!(e instanceof WebAssembly.RuntimeError)) return `wrong error ${e?.name}`;
    }
    return "ok";
  });
  out.traps = check(() => {
    try { ex.trap_unreach(); return "unreach did not trap"; } catch (e) {
      if (!(e instanceof WebAssembly.RuntimeError)) return `unreach ${e?.name}`;
    }
    try { ex.trap_div0(5); return "div0 did not trap"; } catch (e) {
      if (!(e instanceof WebAssembly.RuntimeError)) return `div0 ${e?.name}`;
    }
    return "ok";
  });
  out.toStringTags = check(() => {
    const want = [
      [WebAssembly[Symbol.toStringTag], "WebAssembly"],
      [mathMod[Symbol.toStringTag], "WebAssembly.Module"],
      [inst[Symbol.toStringTag], "WebAssembly.Instance"],
      [ex.mem[Symbol.toStringTag], "WebAssembly.Memory"],
      [ex.tbl[Symbol.toStringTag], "WebAssembly.Table"],
      [ex.g_exp[Symbol.toStringTag], "WebAssembly.Global"],
    ];
    for (const [got, w] of want) if (got !== w) return `${got} != ${w}`;
    return "ok";
  });
  out.simd = check(() => {
    const s = new WebAssembly.Instance(simdMod);
    if (s.exports.bump() !== 10004) return "bump failed";
    if (s.exports.lane(0) !== 11 || s.exports.lane(2) !== 1003 || s.exports.after() !== 99) return "lanes/after failed";
    const expectTypeErr = (fn, label) => {
      try { fn(); return `${label} did not throw`; } catch (e) {
        if (!(e instanceof TypeError)) return `${label} threw ${e?.name}`;
      }
      return null;
    };
    let err = expectTypeErr(() => new WebAssembly.Global({ value: "v128" }), "Global(v128)")
      || expectTypeErr(() => s.exports.g_imm.value, "g_imm.value")
      || expectTypeErr(() => { s.exports.g_mut.value = 0; }, "g_mut.value=")
      || expectTypeErr(() => s.exports.g_imm.valueOf(), "g_imm.valueOf")
      || expectTypeErr(() => s.exports.take_v128(), "take_v128")
      || expectTypeErr(() => s.exports.ret_v128(), "ret_v128");
    if (err) return err;
    try { new WebAssembly.Instance(simdPeerMod, { e: { f: () => 0, g: 123 } }); return "bad v128 global import did not throw"; } catch (e) {
      if (!(e instanceof WebAssembly.LinkError)) return `bad v128 global import threw ${e?.name}`;
    }
    const peer = new WebAssembly.Instance(simdPeerMod, { e: { f: () => 0, g: s.exports.g_mut } });
    if (peer.exports.lane3() !== 10004) return `peer lane3=${peer.exports.lane3()}`;
    err = expectTypeErr(() => peer.exports.call_f(), "call_f");
    if (err) return err;
    return "ok";
  });
  return out;
};

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/spin")) return spin(path);
    // One in each request, as each takes a good part of the time a turn may have.
    if (path.startsWith("/hostile/")) {
      const [name, test] = Object.entries(hostile)[Number(path.slice(9))];
      return Response.json({ [name]: check(test) });
    }
    if (path === "/after-hibernate") {
      const stub = env.STATE.get(env.STATE.idFromName("hib"));
      return stub.fetch("http://do/after");
    }
    const stub = env.STATE.get(env.STATE.idFromName("hib"));
    await stub.fetch("http://do/init");
    return Response.json(await runChecks(env));
  },
};
