// An entry belongs to the bundle or to the runtime. Only the linker can construct
// a node entry. Even a bundle named "node:util" runs with user permissions.
type Namespace = Record<string, unknown>;
type ModuleRequire = (name: string) => unknown;
interface CommonModule { path: string; exports: unknown }
interface ModuleRecord {
  module: CommonModule;
  namespace: Namespace;
  pending?: Promise<void>;
}
type ModuleEntry =
  | { kind: "text" | "data" | "json"; value: string }
  | { kind: "wasm"; value: number }
  | { kind: "esm" | "node" | "cjs"; tla: boolean; deps: string[];
      run: (exports: unknown, require: ModuleRequire, module: CommonModule, filename: string, dirname: string,
        link: ModuleRequire, dynamic: ModuleRequire, meta: object, ...fs: (FsHost | undefined)[]) => void | Promise<void> };
type ModuleTable = [string, ModuleEntry][];

const _ownApp = (): boolean => !_localWorker.startsWith("dynamic:");
const _BUNDLE = "file:///bundle/";
const _pathOf = (name: string): string => name.split(/[?#]/, 1)[0];
const _relativeModule = (from: string, name: string): string => {
  const segments = name.startsWith("/") ? [] : _pathOf(from).split("/").slice(0, -1);
  for (const part of _pathOf(name).split("/")) {
    if (part === "." || !part) continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }
  return segments.join("/") + name.slice(_pathOf(name).length);
};
const _moduleRegistry = (entries: ModuleTable, main: string, config: AppConfig) => {
  const modules = new Map<string, ModuleEntry>();
  const builtins = new Map<string, ModuleEntry>();
  for (const [name, entry] of entries) (entry.kind === "node" ? builtins : modules).set(name, entry);
  const loaded = new Map<string, ModuleRecord>();
  const modern = config.modern;
  // Before a date Workers lacks some of these modules, and Wrangler bundles a stand-in. BLADE does not, so an app of its
  // own finds them whatever its date. A loaded Worker never went through a bundler: it gets what its date has.
  const since = (date: string): boolean => _ownApp() || _compatDate >= date;
  const v2 = !!config.node && (_ownApp() || !config.legacyNode);
  if (builtins.has("node:internal/fs")) _fsHost = _makeFsHost(entries, config.node?.noBundle === true);
  const builtin = new Map<string, object>([
    ["cloudflare:email", { EmailMessage }], ["cloudflare:workers", _WORKERS_MODULE], ["cloudflare:sockets", _SOCKETS_MODULE],
    ["cloudflare:workflows", { NonRetryableError }],
    ["node:async_hooks", _ASYNC_HOOKS_MODULE],
  ]);
  const available = (name: string): boolean => {
    if (!name.startsWith("node:") || name === "node:process") return true;
    if (name.startsWith("node:internal/")) return false;
    if (!config.node) return !!config.als && name === "node:async_hooks";
    if (name === "node:fs") return _flags.has("enable_nodejs_fs_module") ||
      (!_flags.has("disable_nodejs_fs_module") && since("2025-09-01"));
    if (name === "node:os") return since("2025-09-01");
    return true;
  };
  const resolve = (from: string, spec: string): string => {
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) return _relativeModule(from, spec);
    if (spec === "node:sys" || (v2 && spec === "sys")) return "node:util";
    const node = "node:" + spec.replace(/\/$/, "");
    if (v2 && (builtins.has(node) || builtin.has(node) || _NODE_MISSING.has(spec) || modules.has(node))) return node;
    return spec;
  };
  const url = (name: string): string => /^[a-zA-Z][\w+.-]*:/.test(name) ? name : _BUNDLE + name;
  const missing = (from: string, spec: string, name: string, mode: string): never => {
    if (modern) throw new Error("Module not found: " + (mode === "require" ? spec : url(name)));
    throw new Error('No such module "' + name + '".' + (mode === "static" ? '\n  imported from "' + from + '"' : ""));
  };
  const load = (from: string, spec: string, mode: "static" | "dynamic" | "require" | "main", trusted = false): ModuleRecord => {
    const name = mode === "main" ? spec : resolve(from, spec);
    if (name === "cloudflare:node" && builtins.has("node:internal/cloudflare")) return load(from, "node:internal/cloudflare", mode, true);
    const path = _pathOf(name);
    const user = !trusted && modules.get(path);
    const native = !user && (trusted || available(path));
    const key = native ? "native:" + path : "file:" + (modern ? name : path);
    const cached = loaded.get(key);
    const entry = user || (native ? builtins.get(path) : undefined);
    if (entry && "tla" in entry && entry.tla && mode === "require") {
      if (modern) throw new Error("Top-level await is not supported in this context for module: " + url(name));
      if (!_flags.has("enable_top_level_await_in_require")) throw new Error("Top-level await in module is not permitted at this time.");
      if (!cached || cached.pending) throw new Error("Top-level await in module is unsettled.");
    }
    if (cached) return cached;
    const filename = (modern ? "/bundle/" : "/") + path;
    const dirname = filename.slice(0, filename.lastIndexOf("/")) || "/";
    const ns: Namespace = {};
    const module: CommonModule = { path: modern ? url(path) : filename, exports: entry?.kind === "cjs" ? {} : ns };
    const record: ModuleRecord = { module, namespace: ns };
    // Install the record before evaluation so a cycle sees the current module.exports.
    loaded.set(key, record);
    const finish = (): void => {
      if (entry?.kind === "cjs") ns.default = module.exports;
      else if (entry?.kind === "esm" || entry?.kind === "node") delete ns.__esModule;
      if (entry?.kind === "node") _nodeExports(ns);
      if (path === "node:buffer" && native) _nodeBuffer(ns as unknown as NodeBufferModule);
      if (entry?.kind === "node" && path === "node:process") {
        const proc = (ns as NodeProcessModule).default;
        if (_compatibilityFlags.nodejs_process_version_24) {
          const version = "v24.22.2";
          Object.assign(proc, { version });
          Object.assign(ns, { version });
          proc.versions.node = version.slice(1);
        }
        if (config.node && _compatibilityFlags.nodejs_compat_populate_process_env) Object.assign(proc.env, config.node.env);
        const getBuiltinModule = (id: string) => {
          if (typeof id !== "string") throw new TypeError("The id must be a string");
          const name = id.startsWith("node:") ? id : "node:" + id;
          if (!available(name) || !(builtins.has(name) || builtin.has(name) || _NODE_MISSING.has(name.slice(5)))) return undefined;
          return load("", name, "static", true).namespace.default;
        };
        ns.getBuiltinModule = getBuiltinModule;
        Object.assign(proc, { getBuiltinModule });
      }
      if (!native && (modern || _flags.has("require_returns_namespace"))) {
        // A non-strict CommonJS assignment to a namespace is silently ignored.
        record.namespace = new Proxy(Object.freeze(ns), { set: () => true });
      }
    };
    try {
      if (!entry) {
        const value = native && builtin.get(path);
        if (value) record.namespace = value as Namespace;
        else if (native && path.startsWith("node:") && _NODE_MISSING.has(path.slice(5)) && path !== "node:sys") {
          record.namespace = _missingModule(path);
        } else return missing(from, spec, name, mode);
      } else if ("value" in entry) {
        if (entry.kind === "wasm") ns.default = _moduleAt(entry.value);
        else if (entry.kind === "data") ns.default = Uint8Array.fromBase64(entry.value).buffer;
        else if (entry.kind === "json") ns.default = JSON.parse(entry.value);
        else ns.default = entry.value;
        finish();
      } else {
        const internal = entry.kind === "node";
        const link = (n: string) => load(path, n, "static", internal).namespace;
        const dynamic = async (n: string) => {
          const dep = load(path, String(n), "dynamic", internal);
          if (dep.pending) await dep.pending;
          return dep.namespace;
        };
        const require = (n: string): unknown => {
          if (internal && path === "node:process" && n.startsWith("node:") && !available(n)) return undefined;
          const dep = load(path, n, "require", internal);
          const target = _pathOf(resolve(path, n));
          const kind = !internal && modules.get(target)?.kind;
          if (!kind) return dep.namespace.default ?? dep.namespace;
          if (!modern && _flags.has("require_returns_namespace")) return dep.namespace;
          if (kind === "cjs") return dep.module.exports;
          if (kind !== "esm") return dep.namespace.default;
          if (modern || (_flags.has("export_commonjs_namespace") && !("default" in dep.namespace))) return dep.namespace;
          return dep.namespace.default;
        };
        const meta = modern ? { url: url(name), main: name === main, filename, dirname,
          resolve: (n: string) => url(resolve(path, String(n))) } : {};
        const run = () => entry.run.call(entry.kind === "cjs" ? _globalThis : undefined,
          module.exports, require, module, filename, dirname, link, dynamic, meta, ...(path === "node:internal/fs" && internal ? [_fsHost] : []));
        const waiting: Promise<void>[] = [];
        for (const n of entry.deps) {
          const dep = load(path, n, "static", internal);
          if (dep.pending) waiting.push(dep.pending);
        }
        const result = waiting.length ? Promise.all(waiting).then(run) : run();
        if (result) {
          record.pending = result.then(() => { finish(); delete record.pending; });
        } else finish();
      }
      return record;
    } catch (error) {
      loaded.delete(key);
      throw error;
    }
  };
  return {
    node: (name: string) => load("", name, "static", true).namespace,
    main: () => load("", main, "main"),
  };
};
