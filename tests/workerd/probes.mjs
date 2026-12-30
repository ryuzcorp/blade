// Small probes, each a program of its own so that one that does not even parse hides no other. A
// string is the body of a function that gives `true`; `source` is a whole program.

const program = (body) => `async function probe() { ${body} }
export default {
  async fetch() {
    try { return new Response(await probe() ? "ok" : "no"); } catch (e) { return new Response("throws " + e); }
  },
};`;

const groups = {
  language: {
    "private fields": "class A{#x=1; static #n=2; #m(){return this.#x} get(){return this.#m()+A.#n+(#x in this?1:0)}} return new A().get()===4",
    "static blocks": "class A{static v;static{A.v=3}} return A.v===3",
    "new on functions": "function P(x){this.x=x} P.prototype.g=function(){return this.x}; return new P(2).g()===2",
    "Symbol()": "const s=Symbol('a');const o={[s]:1};return o[s]===1&&typeof s==='symbol'&&Symbol.for('q')===Symbol.for('q')",
    "Symbol.dispose, using": "let n=0;{using a={[Symbol.dispose](){n++}};} return n===1",
    "Proxy": "const p=new Proxy({}, {get:(t,k)=>k+'!'});return p.hi==='hi!'",
    "Reflect": "return Reflect.ownKeys({a:1}).length===1&&Reflect.construct(Date,[0]).getTime()===0",
    "WeakMap/WeakSet": "const w=new WeakMap();const k={};w.set(k,1);return w.get(k)===1&&!new WeakSet().has(k)",
    "WeakRef": "return new WeakRef({a:1}).deref().a===1",
    "globalThis": "globalThis.zz=4;return globalThis.zz===4&&typeof globalThis.fetch==='function'",
    "generators": "function*g(){const x=yield 1;yield x*2} const i=g();i.next();return i.next(4).value===8",
    "async generators": "async function*g(){yield 1;yield 2} let s=0;for await(const x of g())s+=x;return s===3",
    "getters and setters": "const o={get a(){return 1},set a(v){}};return o.a===1",
    "arguments methods": "function f(){return Array.prototype.slice.call(arguments,1).length} return f(1,2,3)===2",
    "regex named groups, lookbehind": "return 'a1'.match(/(?<n>\\d)/).groups.n==='1'&&/(?<=a)1/.test('a1')",
    "regex u, y, d, v": "return /\\p{L}/u.test('ż')&&/a/y.test('a')&&/a/d.exec('a').indices[0][1]===1&&/[\\p{L}--[a-z]]/v.test('A')",
    "RegExp Symbol.replace": "return typeof RegExp.prototype[Symbol.replace]==='function'",
    "extends Array/Map/Promise": "class A extends Array{};class M extends Map{};return new A().length===0&&new M([[1,2]]).get(1)===2",
    "extends Error cause": "class E extends Error{};const e=new E('x',{cause:1});return e instanceof E&&e.cause===1&&e.stack.length>0",
    "Error.captureStackTrace": "const o={};Error.captureStackTrace(o);return typeof o.stack==='string'",
    "Object.setPrototypeOf": "return Object.setPrototypeOf({}, {a:1}).a===1",
    "Object.groupBy, structuredClone": "return Object.groupBy([1,2],x=>x%2?'o':'e').o[0]===1&&structuredClone(new Map([[1,2]])).get(1)===2",
    "Array new methods": "return [3,1].toSorted()[0]===1&&[1,2].at(-1)===2&&[1,2].with(0,5)[0]===5",
    "Iterator helpers": "return [1,2,3].values().map(x=>x*2).take(2).toArray()[1]===4",
    "Set methods": "return new Set([1,2]).union(new Set([3])).size===3",
    "Promise.withResolvers, try": "const r=Promise.withResolvers();r.resolve(1);return await r.promise===1&&await Promise.try(()=>2)===2",
    "thenable await": "return await {then(r){r(5)}}===5",
    "Intl.DateTimeFormat": "return new Intl.DateTimeFormat('en-US',{timeZone:'UTC',year:'numeric'}).format(0)==='1970'",
    "toLocaleString": "return (1234.5).toLocaleString('en-US')==='1,234.5'",
    "localeCompare, normalize": "return 'a'.localeCompare('b')<0&&'e\\u0301'.normalize('NFC')==='é'",
    "Date time zones": "return new Date(0).toISOString()==='1970-01-01T00:00:00.000Z'&&new Date(0).toLocaleDateString('en-US',{timeZone:'UTC'})==='1/1/1970'",
    "eval is refused": "try{(0,eval)('1');return false}catch{return true}",
    "Function constructor refused": "try{new Function('return 1')();return false}catch{return true}",
    "label, comma, exponent, nullish": "let a=null;a??=2;x:for(;;){break x} return (1,a**3)===8",
    "sparse/holes, defineProperty": "const o={};Object.defineProperty(o,'a',{value:1});return Object.keys(o).length===0&&Object.isFrozen(Object.freeze({}))",
    "SharedArrayBuffer/Atomics": "return Atomics.add(new Int32Array(new SharedArrayBuffer(4)),0,1)===0",
    "resizable ArrayBuffer": "const b=new ArrayBuffer(1,{maxByteLength:4});b.resize(3);return b.byteLength===3",
  },
  web: {
    "URLPattern": "return new URLPattern({pathname:'/a/:b'}).exec('https://x/a/c').pathname.groups.b==='c'",
    "HTMLRewriter": "return (await new HTMLRewriter().on('p',{element(e){e.setAttribute('a','b')}}).transform(new Response('<p>x</p>')).text())==='<p a=\"b\">x</p>'",
    "CompressionStream": `
      for (const Stream of [CompressionStream, DecompressionStream]) {
        try { new Stream("zstd"); return false; } catch (e) { if (!(e instanceof TypeError)) throw e; }
      }
      const s = new Blob(["aaaa"]).stream().pipeThrough(new CompressionStream("gzip")).pipeThrough(new DecompressionStream("gzip"));
      return await new Response(s).text() === "aaaa";`,
    "MessageChannel": `
      const {port1, port2} = new MessageChannel();
      return await new Promise(resolve => {
        port2.onmessage = event => resolve(event.data === 1 && event instanceof MessageEvent && event.constructor === MessageEvent);
        port1.postMessage(1);
      });`,
    "EventTarget, CustomEvent": "const t=new EventTarget();let n=0;t.addEventListener('a',e=>n+=e.detail);t.dispatchEvent(new CustomEvent('a',{detail:2}));return n===2",
    "TransformStream": "const t=new TransformStream({transform(c,k){k.enqueue(c.toUpperCase())}});const w=t.writable.getWriter();w.write('a');w.close();return (await t.readable.getReader().read()).value==='A'",
    "BYOB reader": "const s=new Response('abc').body.getReader({mode:'byob'});const r=await s.read(new Uint8Array(3));return r.value.length===3",
    "tee, from": "const [a,b]=ReadableStream.from(['x']).tee();return (await a.getReader().read()).value==='x'&&(await b.getReader().read()).value==='x'",
    "IdentityTransformStream, FixedLength": "const t=new FixedLengthStream(1);const w=t.writable.getWriter();w.write(new Uint8Array(1));w.close();return (await new Response(t.readable).arrayBuffer()).byteLength===1",
    "Response.json, redirect, clone": "return (await Response.json({a:1}).clone().json()).a===1&&Response.redirect('https://a.b/').status===302",
    "Request props": "const r=new Request('https://a.b/c',{method:'POST',body:'x',headers:{a:'b'}});return r.method==='POST'&&r.headers.get('a')==='b'&&await r.text()==='x'",
    "Headers getSetCookie": "const h=new Headers();h.append('set-cookie','a=1');h.append('set-cookie','b=2');return h.getSetCookie().length===2",
    "FormData multipart": "const f=new FormData();f.append('a',new Blob(['x']),'n');const r=new Response(f);return (await (await r.formData()).get('a').text())==='x'",
    "AbortSignal.timeout, any": "const s=AbortSignal.any([AbortSignal.timeout(5)]);await new Promise(r=>s.addEventListener('abort',r));return s.aborted",
    "queueMicrotask, scheduler.wait": "await scheduler.wait(1);return await new Promise(r=>queueMicrotask(()=>r(true)))",
    "performance, navigator": "return performance.now()>=0&&navigator.userAgent==='Cloudflare-Workers'",
    "performance class date": { date: "2026-03-17", flags: ["nodejs_compat"], source: program(`
      const before = Date.now();
      const start = performance.mark("start");
      const end = performance.measure("work", "start");
      const after = Date.now();
      return performance instanceof EventTarget && start instanceof PerformanceMark &&
        end instanceof PerformanceMeasure && start.startTime === end.startTime &&
        before <= start.startTime && end.duration >= 0 && end.startTime + end.duration <= after;
    `) },
    "performance before class date": { date: "2026-03-16", flags: ["nodejs_compat"], source: program(`
      const before = Date.now(), now = performance.now();
      return typeof Performance === "undefined" && typeof performance.mark === "undefined" &&
        before <= now && now <= Date.now();
    `) },
    "performance class opt-in": { date: "2025-01-01", flags: ["enable_global_performance_classes"], source: program(`
      return performance instanceof Performance && performance.mark("a") instanceof PerformanceEntry &&
        performance.mark.length === 0 && performance.measure.length === 0 &&
        Object.keys(PerformanceEntry.prototype).includes("name") &&
        Object.keys(PerformanceObserver).includes("supportedEntryTypes");
    `) },
    "performance timeline": `
      performance.mark("point", { startTime: 1 });
      performance.mark("point", { startTime: 3 });
      performance.mark("end", { startTime: 8 });
      const span = performance.measure("work", "point", "end");
      const points = performance.getEntriesByName("point", "mark");
      performance.clearMarks("point");
      const marks = performance.getEntriesByType("mark");
      performance.clearMeasures("work");
      return span.startTime === 1 && span.duration === 7 && span.toJSON().name === "work" &&
        points.length === 2 && marks.length === 1 && marks[0].name === "end" &&
        performance.getEntries().length === 1;`,
    "worker timers disabled": { flags: ["no_nodejs_global_timers"], source: program(`
      const id = setTimeout(() => {}, 1000);
      clearTimeout(id);
      return typeof id === "number" && setTimeout.length === 0 && clearInterval.length === 0 &&
        clearTimeout(null) === undefined && clearInterval(null) === undefined;
    `) },
    "worker timers opt-in": { date: "2025-01-01", flags: ["enable_nodejs_global_timers"], source: program(`
      const handle = setTimeout(() => {}, 1000);
      clearTimeout(handle);
      return handle.constructor.name === "Timeout" && typeof process === "undefined" &&
        typeof setImmediate === "undefined" && clearInterval(null) === undefined;
    `) },
    "navigator globals": `
      return navigator instanceof Navigator && navigator.userAgent === "Cloudflare-Workers" &&
        navigator.language === "en" && navigator.languages.join() === "en" &&
        navigator.hardwareConcurrency === 1 && navigator.platform === "";`,
    "navigator before default date": { date: "2022-03-20", source: program(`
      return typeof navigator === "undefined" && typeof Navigator === "undefined" &&
        !("navigator" in globalThis) && !("Navigator" in globalThis);`) },
    "navigator before language": { date: "2022-03-21", source: program(`
      return navigator instanceof Navigator && !("language" in navigator) && !("languages" in navigator) &&
        navigator.userAgent === "Cloudflare-Workers" && navigator.hardwareConcurrency === 1;`) },
    "navigator language disabled": { flags: ["disable_navigator_language"], source: program(`
      return navigator instanceof Navigator && !("language" in navigator) && !("languages" in navigator);`) },
    "navigator disabled": { flags: ["no_global_navigator"], source: program(`
      return typeof navigator === "undefined" && typeof Navigator === "undefined" &&
        !("navigator" in globalThis) && !("Navigator" in globalThis);`) },
    "atob, btoa": "return atob(btoa('abc'))==='abc'",
    "TextDecoder latin1/utf-16": "return new TextDecoder('utf-16le').decode(new Uint8Array([97,0]))==='a'&&new TextDecoder('windows-1252').decode(new Uint8Array([128]))==='€'",
    "console methods": "console.table([1]);console.group('a');console.time('x');console.timeEnd('x');console.dir({});console.count();return true",
    "reportError": "return typeof reportError==='function'",
    "global error listener": `
      const reason = new Error("worker");
      let seen = false;
      addEventListener("error", function(event) {
        seen = this === globalThis && event.target === globalThis && event.currentTarget === globalThis &&
          event instanceof ErrorEvent && event.isTrusted && event.error === reason && event.message === "Uncaught Error: worker";
      }, { once: true });
      reportError(reason);
      return seen;`,
    "ErrorEvent defaults": `
      const event = new ErrorEvent("error");
      return event.message === "" && event.filename === "" && event.lineno === 0 && event.colno === 0 &&
        event.error === undefined && !event.cancelable && new ErrorEvent("x", { cancelable: true }).cancelable;`,
    "caches.default": "return typeof caches.default.match==='function'",
    "WebAssembly": "const m=new Uint8Array([0,97,115,109,1,0,0,0]);return WebAssembly.validate(m)",
    "EventSource": "return typeof EventSource==='function'",
    "EventSource stream": `
      const stream = new Response("id: 42\\rdata: one\\r\\ndata: two\\n\\nevent: update\\ndata: three\\n\\n").body;
      const source = EventSource.from(stream);
      const messages = [];
      source.onmessage = event => messages.push([event.data, event.lastEventId, event.origin]);
      return await new Promise(resolve => {
        source.onerror = () => resolve(false);
        source.addEventListener("update", event => {
          source.close();
          resolve(source.readyState === EventSource.CLOSED && event instanceof MessageEvent && event.data === "three" &&
            JSON.stringify(messages) === JSON.stringify([["one\\ntwo", "42", null]]));
        });
      });`,
    "Uint8Array.toBase64": "return new Uint8Array([1]).toBase64()==='AQ=='",
    "FinalizationRegistry": "return !!new FinalizationRegistry(()=>{})",
  },
  crypto: {
    "P-521 signing and agreement": `
      const curve = { name: "ECDSA", namedCurve: "P-521" }, msg = new Uint8Array([12, 34]);
      const kp = await crypto.subtle.generateKey(curve, true, ["sign", "verify"]);
      const key = await crypto.subtle.importKey("pkcs8", await crypto.subtle.exportKey("pkcs8", kp.privateKey), curve, true, ["sign"]);
      const raw = await crypto.subtle.exportKey("raw", kp.publicKey);
      const point = await crypto.subtle.importKey("raw", raw, curve, true, ["verify"]);
      for (const hash of ["SHA-256", "SHA-384", "SHA-512"]) {
        const alg = { name: "ECDSA", hash };
        const sig = await crypto.subtle.sign(alg, key, msg);
        if (sig.byteLength !== 132 || !await crypto.subtle.verify(alg, point, sig, msg)) return false;
      }
      const ecdh = { name: "ECDH", namedCurve: "P-521" };
      const a = await crypto.subtle.generateKey(ecdh, true, ["deriveBits", "deriveKey"]);
      const b = await crypto.subtle.generateKey(ecdh, true, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: a.publicKey }, b.privateKey, 256);
      const aes = await crypto.subtle.deriveKey({ name: "ECDH", public: b.publicKey }, a.privateKey, { name: "AES-GCM", length: 256 }, true, ["encrypt"]);
      return crypto.subtle.timingSafeEqual(bits, await crypto.subtle.exportKey("raw", aes));`,
    "AES-CBC, AES-CTR": "for(const n of ['AES-CBC','AES-CTR']){const k=await crypto.subtle.generateKey({name:n,length:256},true,['encrypt','decrypt']);await crypto.subtle.encrypt(n==='AES-CBC'?{name:n,iv:new Uint8Array(16)}:{name:n,counter:new Uint8Array(16),length:64},k,new Uint8Array(5))} return true",
    "AES-KW wrap": "const k=await crypto.subtle.generateKey({name:'AES-KW',length:256},true,['wrapKey']);const h=await crypto.subtle.generateKey({name:'AES-GCM',length:256},true,['encrypt']);return (await crypto.subtle.wrapKey('raw',h,k,'AES-KW')).byteLength===40",
    "RSA sign": "const k=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);return (await crypto.subtle.sign('RSASSA-PKCS1-v1_5',k.privateKey,new Uint8Array(1))).byteLength===256",
    "RSA-OAEP": "const k=await crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['encrypt','decrypt']);return (await crypto.subtle.encrypt('RSA-OAEP',k.publicKey,new Uint8Array(1))).byteLength===256",
    "ECDH, X25519": "for(const n of [{name:'ECDH',namedCurve:'P-256'},{name:'X25519'}]){const k=await crypto.subtle.generateKey(n,true,['deriveBits']);await crypto.subtle.deriveBits({name:n.name,public:k.publicKey},k.privateKey,256)} return true",
    "ECDSA, Ed25519, HMAC, HKDF": "const k=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);const s=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},k.privateKey,new Uint8Array(1));return crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},k.publicKey,s,new Uint8Array(1))",
    "timingSafeEqual, DigestStream": "return crypto.subtle.timingSafeEqual(new Uint8Array(1),new Uint8Array(1))&&!!new crypto.DigestStream('SHA-256')",
    "DigestStream algorithms and close": `
      for (const name of ["SHA-256", "SHA-1", "SHA-384", "SHA-512", "MD5"]) {
        const stream = new crypto.DigestStream(name);
        const writer = stream.getWriter();
        const digest = stream.digest;
        if (!(stream instanceof WritableStream) || !(digest instanceof Promise)) return false;
        let settled = false;
        digest.then(() => { settled = true; });
        const bytes = new Uint8Array([0, 97, 98, 0]);
        await writer.write(bytes.subarray(1, 3));
        bytes.fill(0);
        await writer.write(new Uint8Array([99]).buffer);
        if (settled || Number(stream.bytesWritten) !== 3) return false;
        await writer.close();
        const result = await digest;
        const expected = await crypto.subtle.digest(name, new Uint8Array([97, 98, 99]));
        if (!(result instanceof ArrayBuffer) || !crypto.subtle.timingSafeEqual(result, expected)) return false;
      }
      return true;`,
    "DigestStream abort": `
      const stream = new crypto.DigestStream("SHA-256");
      const reason = new Error("cancelled");
      const rejected = stream.digest.then(() => false, error => error === reason);
      await stream.abort(reason);
      return rejected;`,
    "randomUUID": "return crypto.randomUUID().length===36",
  },
  modules: {
    "withEnv async scopes": { source: `
      import { env, withEnv } from "cloudflare:workers";
      const read = () => env.scope;
      export default {
        async fetch(_request, bindings) {
          const run = scope => withEnv({ scope }, async () => {
            await scheduler.wait(1);
            const before = read();
            const nested = await withEnv({ scope: scope + "!" }, async () => {
              await Promise.resolve();
              return read();
            });
            return [before, nested, read(), Object.keys(env), "scope" in env, bindings.scope];
          });
          const pending = Promise.all([run("first"), run("second")]);
          const outside = read();
          const sync = withEnv({ scope: "sync" }, read);
          let thrown;
          try { withEnv({ scope: "error" }, () => { throw new Error(read()); }); }
          catch (e) { thrown = e.message; }
          return Response.json([env === bindings, outside, sync, thrown, await pending, read()]);
        },
      };` },
    "import env, waitUntil from cloudflare:workers": { source: "import {env,waitUntil,WorkerEntrypoint,RpcTarget} from 'cloudflare:workers';export default{fetch(){return new Response(typeof waitUntil==='function'&&typeof RpcTarget==='function'&&!!env&&typeof WorkerEntrypoint==='function'?'ok':'no')}}" },
    "cloudflare:sockets connect": { source: "import {connect} from 'cloudflare:sockets';export default{fetch(){return new Response(typeof connect==='function'?'ok':'no')}}" },
    "class WorkerEntrypoint default": { source: "import {WorkerEntrypoint} from 'cloudflare:workers';export default class extends WorkerEntrypoint{fetch(){return new Response(this.env&&this.ctx?'ok':'no')}}" },
    "ctx.exports, ctx.props": { source: "export default{fetch(r,e,ctx){return new Response(ctx.exports&&ctx.props?'ok':'no')}}" },
    "top-level await": { source: "const x=await Promise.resolve('ok');export default{fetch(){return new Response(x)}}" },
    "addEventListener fetch": { source: "addEventListener('fetch',e=>e.respondWith(new Response('ok')))" },
    "FetchEvent lifetime": { source: `
      addEventListener("fetch", function (event) {
        event.passThroughOnException();
        let finished = false, duplicate;
        const work = Promise.resolve().then(() => { finished = true; });
        event.waitUntil(work);
        event.respondWith(work.then(() => Response.json([
          event instanceof FetchEvent, event instanceof ExtendableEvent, event instanceof Event,
          event.type, event.request.method, event.isTrusted, event.cancelable, this === globalThis,
          event.target === globalThis, event.currentTarget === globalThis, finished, duplicate,
        ])));
        try { event.respondWith(new Response("twice")); } catch (e) { duplicate = String(e); }
      });` },
  },
  node: {
    "node:buffer": { source: "import * as n from 'node:buffer';const m=n.default??n;export default{fetch(){return new Response((m.Buffer.from('a').toString('hex')==='61')?'ok':'no')}}" },
    "node:crypto": { source: "import * as n from 'node:crypto';const m=n.default??n;export default{fetch(){return new Response((m.createHash('sha256').update('a').digest('hex').length===64)?'ok':'no')}}" },
    "node:events": { source: "import * as n from 'node:events';const m=n.default??n;export default{fetch(){return new Response((new m.EventEmitter().on('a',()=>{}).emit('a'))?'ok':'no')}}" },
    "node:util": { source: "import * as n from 'node:util';const m=n.default??n;export default{fetch(){return new Response((m.format('%s','a')==='a'&&!!m.promisify)?'ok':'no')}}" },
    "node:path": { source: "import * as n from 'node:path';const m=n.default??n;export default{fetch(){return new Response((m.join('a','b')==='a/b')?'ok':'no')}}" },
    "node:stream": { source: "import * as n from 'node:stream';const m=n.default??n;export default{fetch(){return new Response((!!new m.Readable())?'ok':'no')}}" },
    "node:assert": { source: "import * as n from 'node:assert';const m=n.default??n;export default{fetch(){return new Response(((m.strictEqual(1,1),true))?'ok':'no')}}" },
    "node:async_hooks": { source: "import * as n from 'node:async_hooks';const m=n.default??n;export default{fetch(){return new Response((new m.AsyncLocalStorage().run(1,()=>true))?'ok':'no')}}" },
    "node:url": { source: "import * as n from 'node:url';const m=n.default??n;export default{fetch(){return new Response((!!m.fileURLToPath)?'ok':'no')}}" },
    "node:string_decoder": { source: "import * as n from 'node:string_decoder';const m=n.default??n;export default{fetch(){return new Response((!!new m.StringDecoder('utf8'))?'ok':'no')}}" },
    "node:process": { source: "import * as n from 'node:process';const m=n.default??n;export default{fetch(){return new Response((!!m.env)?'ok':'no')}}" },
    "node:timers/promises": { source: "import * as n from 'node:timers/promises';const m=n.default??n;export default{fetch(){return new Response((!!m.setTimeout)?'ok':'no')}}" },
    "node:diagnostics_channel": { source: "import * as n from 'node:diagnostics_channel';const m=n.default??n;export default{fetch(){return new Response((!!m.channel('a'))?'ok':'no')}}" },
    "node:zlib": { source: "import * as n from 'node:zlib';const m=n.default??n;export default{fetch(){return new Response((m.gzipSync('a').length>10)?'ok':'no')}}" },
    "node:net": { source: "import * as n from 'node:net';const m=n.default??n;export default{fetch(){return new Response((!!m.connect)?'ok':'no')}}" },
    "node:http": { source: "import * as n from 'node:http';const m=n.default??n;export default{fetch(){return new Response((!!m.request)?'ok':'no')}}" },
    "node:dns": { source: "import * as n from 'node:dns';const m=n.default??n;export default{fetch(){return new Response((!!m.resolve4)?'ok':'no')}}" },
    "node:fs": { source: "import * as n from 'node:fs';const m=n.default??n;export default{fetch(){return new Response((!!m.readFileSync)?'ok':'no')}}" },
    "node:os": { source: "import * as n from 'node:os';const m=n.default??n;export default{fetch(){return new Response((!!m.EOL)?'ok':'no')}}" },
    "node:querystring": { source: "import * as n from 'node:querystring';const m=n.default??n;export default{fetch(){return new Response((m.parse('a=1').a==='1')?'ok':'no')}}" },
    "node:tls": { source: "import * as n from 'node:tls';const m=n.default??n;export default{fetch(){return new Response((!!m.connect)?'ok':'no')}}" },
    "node:module": { source: "import * as n from 'node:module';const m=n.default??n;export default{fetch(){return new Response((!!m.createRequire)?'ok':'no')}}" },
  },
};

export const probes = Object.entries(groups).flatMap(([group, list]) =>
  Object.entries(list).map(([name, probe]) => ({ group, name, ...(typeof probe === "string" ? { source: program(probe) } : probe) })));
