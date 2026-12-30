// Runs web-platform-tests, the official tests of the web's interfaces, in BLADE, and compares what fails with
// failing.txt. That list may only get shorter: a new failure and a stale line both fail the run.
//
// Usage: run.sh [--update] [--verbose] [path-prefix ...]     (prefixes below the suite, as url/)
// BLADE names the binary (default: the repo's bin/blade), WPT_JOBS how many run at once.

import { attachWebSocketPeer } from "../ws-peer.mjs";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// What Workers have of the web, as far as a test can do without the suite's own server.
const directories = [
  "FileAPI", "WebCryptoAPI", "compression", "console", "dom/abort", "dom/events", "encoding", "fetch/api/abort", "fetch/api/basic",
  "fetch/api/body", "fetch/api/headers", "fetch/api/request", "fetch/api/response", "fetch/data-urls", "hr-time",
  "html/infrastructure/safe-passing-of-structured-data", "html/webappapis", "mimesniff", "streams", "url", "urlpattern", "webidl",
  "webmessaging/message-channels", "websockets",
];
// Of those, what Workers do not have.
const absent = ["FileAPI/fileReader", "FileAPI/reading-data-section/filereader", "FileAPI/url/", "WebCryptoAPI/modern-algos/"];
// One file is one request, and so one turn, which gets a second. These want more.
const heavy = /generateKey\/successes_RSA|\/wrapKey_unwrapKey|\/pbkdf2|console-log-large-array|encodeInto-tail-unmodified|mime-types\/parsing/;
const args = process.argv.slice(2);
if (args.includes("--directories")) {
  console.log(["LICENSE.md", "resources/testharness.js", "resources/webidl2/lib/webidl2.js", "resources/idlharness.js", "common/", "interfaces/", "fetch/api/resources/", ...directories.map((d) => `${d}/`)].map((d) => `/${d}`).join("\n"));
  process.exit();
}

const here = dirname(fileURLToPath(import.meta.url));
const suite = join(here, ".suite");
const listFile = join(here, "failing.txt");
const binary = process.env.BLADE ?? join(here, "..", "..", "bin", "blade");
const jobs = Number(process.env.WPT_JOBS ?? availableParallelism());
const deadlineMs = 20_000;
const update = args.includes("--update"), verbose = args.includes("--verbose");
const prefixes = args.filter((a) => !a.startsWith("--"));

// The suite's own server has another name for one of them.
const read = (path) => readFileSync(join(suite, path.replace("resources/WebIDLParser.js", "resources/webidl2/lib/webidl2.js")), "utf8");
const metas = (code, key) => [...code.matchAll(/^\/\/ META: (\w+)=(.*)$/gm)].filter((m) => m[1] === key).map((m) => m[2].trim());

/** Why no Worker can be asked for this test, or undefined. */
const outOfScope = (path, code) => {
  if (path.startsWith("websockets/")) {
    // The local peer speaks the default HTTP/1.1 echo protocol. Other handlers
    // require WPT's server, browser globals, or the separate WebSocketStream API.
    if (!/^websockets\/(Create-|Send-|Close-|constructor\.|eventhandlers\.|binaryType-)/.test(path)
      || /on-worker-shutdown|non-absolute-url|Close-delayed|Close-server-initiated/.test(path)) return "needs the suite's server or a browser";
  }
  if (absent.some((p) => path.startsWith(p)) || /(FileReader|OffscreenCanvas|Ed448|X448|curve448)/.test(path)) return "not in Workers";
  if (heavy.test(path)) return "more than a second of work";
  const globals = metas(code, "global").join().split(",");
  if (globals[0] && !globals.some((g) => g.includes("worker") && g !== "serviceworker" && g !== "sharedworker")) return "for windows only";
  if (/\.py\b|get-host-info|\{\{/.test(code) || path.includes(".sub.")) return "needs the suite's server";
  if (path.includes(".tentative.")) return "not standard yet";
  if (/new (Shared)?Worker\(|createWasmModule|SharedArrayBuffer\(/.test(code)) return "threads";
};

// The harness takes a global object that is neither a window nor a worker's for a shell.
const harness = `export default function () { const self = globalThis;\n${read("resources/testharness.js")}\n}\n`;
const worker = `import harness from "./harness.js";
import test from "./test.js";
export default {
  async fetch(request, env) {
    const { promise, resolve } = Promise.withResolvers();
    harness();
    setup({ explicit_timeout: true });
    add_completion_callback((tests, status) => {
      resolve({ harness: status.status ? status.message ?? "timeout" : undefined, tests: tests.map((t) => [t.name, t.status, t.message]) });
    });
    globalThis.GLOBAL = { isWindow: () => false, isWorker: () => true, isShadowRealm: () => false };
    globalThis.location = new URL(env.LOCATION);
    // On a timeout retry, give each independent promise test a fresh turn.
    // A whole file of EC vectors can otherwise share one second of CPU.
    if (env.FRESH_TURNS === "1") {
      const register = globalThis.promise_test;
      globalThis.promise_test = (fn, ...args) => register(async function (...params) {
        await scheduler.wait(0);
        return fn.apply(this, params);
      }, ...args);
    }
    // A Worker has no address of its own to start from; here every test has one.
    const { fetch: send, Request: Plain } = globalThis, full = (what) => typeof what === "string" ? new URL(what, env.LOCATION).href : what;
    globalThis.fetch = (what, init) => send(full(what), init);
    globalThis.Request = class Request extends Plain { constructor(what, init) { super(full(what), init); } };
    try { test(); } catch (e) { return Response.json({ harness: String(e?.stack ?? e), tests: [] }); }
    return Response.json(await promise);
  },
};
`;

/** The test and the scripts it names, as one module. */
const bundle = (path, code) => {
  const scripts = metas(code, "script").map((s) => read(s.startsWith("/") ? s.slice(1) : join(dirname(path), s)));
  let all = [...scripts, code].join("\n");
  if (path.startsWith("websockets/")) {
    all = all.replaceAll("{{host}}", "127.0.0.1").replaceAll("{{ports[ws][0]}}", String(files.address().port));
  }
  // Scripts share their functions, and the names they assign without declaring them, through the global object.
  const named = (pattern) => [...new Set([...all.matchAll(pattern)].map((m) => m[1]))];
  return ["export default function () {", ...named(/^(\w+) = /gm).map((name) => `globalThis.${name} ??= undefined;`),
    ...named(/^(?:async )?function\*? (\w+)/gm).map((name) => `if (typeof ${name} === "function") globalThis.${name} = ${name};`), all, "}\n"].join("\n");
};

const files = createServer((request, response) => {
  try {
    const body = readFileSync(join(suite, decodeURIComponent(new URL(request.url, "http://x").pathname)));
    response.writeHead(200, { "content-type": request.url.includes(".json") ? "application/json" : "text/plain" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
attachWebSocketPeer(files);
await new Promise((done) => files.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${files.address().port}`;
const work = mkdtempSync(join(tmpdir(), "wpt-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

/** What the harness says of one test, in a blade of its own. */
const run = async (path, variant, code, number, retry) => {
  const app = join(work, String(number));
  mkdirSync(app);
  writeFileSync(join(app, "worker.js"), worker);
  writeFileSync(join(app, "harness.js"), harness);
  writeFileSync(join(app, "test.js"), bundle(path, code));
  const vars = { LOCATION: `${origin}/${path.replace(/\.js$/, ".worker.html")}${variant}`, FRESH_TURNS: retry ? "1" : "0" };
  const compatibility_date = path.startsWith("websockets/") ? "2026-12-01" : "2026-01-01";
  // Exercise the Performance interface without switching the harness to Node timers.
  const compatibility_flags = path.startsWith("hr-time/") ? ["enable_global_performance_classes"] : undefined;
  writeFileSync(join(app, "wrangler.json"), JSON.stringify({ main: "worker.js", compatibility_date, compatibility_flags, vars }));
  const child = spawn(binary, ["serve", app, "--port", "0", "--cells", "1", "--data", join(app, "data"), "--allow-fetch", "127.0.0.1"], { stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  const { promise: base, resolve, reject } = Promise.withResolvers();
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    said += chunk;
    const at = /listening on (http:\S+)/.exec(said);
    if (at) resolve(at[1]);
  });
  const gone = new Promise((done) => child.on("close", () => { reject(new Error(said)); done(); }));
  try {
    const answer = await fetch(await base, { signal: AbortSignal.timeout(deadlineMs) });
    const text = await answer.text();
    return answer.ok ? JSON.parse(text) : { harness: said.split("\n").filter((l) => !l.includes("listening on")).join(" ").trim() || text, tests: [] };
  } catch (e) {
    return { harness: e.name === "TimeoutError" ? `no end; ${said.split("\n")[1] ?? ""}` : String(e.message ?? e), tests: [] };
  } finally {
    child.kill();
    await gone;
    rmSync(app, { recursive: true, force: true });
  }
};

const skipped = new Map(), queue = [];
for (const directory of directories) {
  for (const entry of readdirSync(join(suite, directory), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".any.js")) continue;
    const path = relative(suite, join(entry.parentPath, entry.name));
    if (prefixes.length && !prefixes.some((p) => path.startsWith(p))) continue;
    const code = read(path), why = outOfScope(path, code);
    if (why) { skipped.set(why, (skipped.get(why) ?? 0) + 1); continue; }
    const variants = metas(code, "variant");
    for (const variant of variants.length ? variants : [""]) {
      if (path.startsWith("websockets/") && variant && variant !== "?default") continue;
      queue.push({ path, variant, code });
    }
  }
}

// One line for each failure: the file, and the name of the test in it. A file whose harness fails has a line of its own.
const key = (path, variant, name) => `${path}${variant}\t${name.replace(/[\0-\x1f\x7f-\x9f\ud800-\udfff\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}`;
const failed = new Map(), ran = new Set();
let passed = 0;
const crowded = [];
const judge = async (number, isAlone) => {
  const { path, variant, code } = queue[number];
  const { harness: problem, tests } = await run(path, variant, code, number, isAlone);
  // A turn's second is the clock's, and shorter when all processors are busy.
  if (!isAlone && /exceeded the configured timeoutMs/.test(problem)) { crowded.push(number); return; }
  ran.add(`${path}${variant}`);
  if (problem !== undefined) failed.set(key(path, variant, "(all of it)"), problem);
  for (const [name, status, message] of tests) {
    if (status === 0) passed++;
    else if (status !== 4) failed.set(key(path, variant, name), message ?? `status ${status}`); // 4: a precondition the test itself found missing
  }
};
let next = 0;
await Promise.all(Array.from({ length: jobs }, async () => { while (next < queue.length) await judge(next++, false); }));
for (const number of crowded) await judge(number, true);
files.close();

if (verbose) for (const [line, problem] of [...failed].sort()) console.log(`${line}\t${String(problem).split("\n")[0]}`);
const known = new Set(update ? [] : readFileSync(listFile, "utf8").split("\n").filter(Boolean));
if (update) writeFileSync(listFile, [...failed.keys()].sort().join("\n") + "\n");
const broken = [...failed.keys()].filter((line) => !update && !known.has(line)).sort();
const fixed = [...known].filter((line) => ran.has(line.split("\t")[0]) && !failed.has(line));
for (const line of broken) console.error(`FAILS   ${line}\t${failed.get(line)}`);
for (const line of fixed) console.error(`PASSES  ${line}: take it out of failing.txt`);
for (const [why, count] of [...skipped].sort((a, b) => b[1] - a[1])) console.log(`${String(count).padStart(6)} files not asked: ${why}`);
console.log(`wpt: ${passed} of ${passed + failed.size} pass (${((100 * passed) / (passed + failed.size)).toFixed(2)}%)`);
process.exitCode = broken.length || fixed.length ? 1 : 0;
