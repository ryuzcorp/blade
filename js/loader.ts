// A loader sends data only. The cell checks the binding and grants, compiles the
// module table in a new VM, and gives its parent a cell-local service address.
interface LoaderCode {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, unknown>;
  env?: Record<string, unknown>;
  globalOutbound?: unknown;
  limits?: { cpuMs?: number; subrequests?: number; subRequests?: number };
  tails?: unknown[];
}

const _loaderModule = (name: string, value: unknown) => {
  if (typeof value === "string") {
    if (name.endsWith(".js")) return { name, kind: "js", value };
    if (!name.endsWith(".py")) {
      const help = name.endsWith(".ts") ? ". If you're trying to load TypeScript, bundle it first with '@cloudflare/worker-bundler' and pass the generated JavaScript modules." : "";
      throw new TypeError("Module name must end with '.js' or '.py' (or the content must be an object indicating the type explicitly). Got: " + name + help);
    }
    value = { py: value };
  }
  if (value && typeof value === "object") {
    const fields = Object.entries(value);
    if (fields.length === 1) {
      const [kind, data] = fields[0];
      if (kind === "py") throw new TypeError('Module "' + name + '" is a Python module, but the main module isn\'t a Python module.');
      if ((kind === "js" || kind === "cjs" || kind === "text") && typeof data === "string") return { name, kind, value: data };
      if (kind === "json") return { name, kind, value: JSON.stringify(data) };
      if ((kind === "wasm" || kind === "data") && (data instanceof ArrayBuffer || ArrayBuffer.isView(data))) {
        return { name, kind, value: _view(data).toBase64() };
      }
    }
  }
  throw new TypeError("Invalid Worker Loader module: " + name);
};

const _configured = new WeakMap<object, ConfigBinding>();
const _loaderBinding = (value: unknown) =>
  value && (typeof value === "object" || typeof value === "function") ? Fetcher.binding(value) : undefined;

const _loadWorker = async (binding: string, code: LoaderCode): Promise<string> => {
  const { mainModule, compatibilityDate, compatibilityFlags = [], globalOutbound } = code;
  const modules = Object.entries(code.modules).map(([name, value]) => _loaderModule(name, value));
  const vars = Object.create(null);
  const capabilities = [];
  const resources = [];
  for (const [name, value] of Object.entries(code.env ?? {})) {
    const stub = _loaderBinding(value);
    const resource = value && typeof value === "object" ? _configured.get(value) : undefined;
    if (stub) capabilities.push({ name, stub });
    else if (resource) resources.push({ name, binding: resource });
    else vars[name] = value;
  }
  const outbound = globalOutbound === null ? null : _loaderBinding(globalOutbound);
  if (globalOutbound != null && !outbound) throw new TypeError("globalOutbound must be a Fetcher or null");
  const tails = (code.tails ?? []).map((consumer) => {
    const stub = _loaderBinding(consumer);
    if (stub?.$ !== "service") throw new TypeError("Worker tails must be service bindings");
    return stub;
  });
  const limits = { cpuMs: code.limits?.cpuMs, subrequests: code.limits?.subrequests ?? code.limits?.subRequests };
  const payload = JSON.stringify({ mainModule, modules, capabilities, resources, outbound, tails, limits,
    options: { compatibility_date: compatibilityDate, compatibility_flags: compatibilityFlags, vars } });
  const { head } = await _call((id) => _send({ t: "req", to: "loader", kind: "load", binding, id }, payload));
  if (typeof head.address !== "string") throw new Error("Worker Loader did not return an address");
  return head.address;
};

interface LoadedClass { target(): Promise<string>; entrypoint: string; props?: string }
const _loadedClasses = new WeakMap<object, LoadedClass>();
const _loadedActors = new Map<string, FacetActor>();

// The parent lends the child a token that the host maps to one storage path.
// The constructor and every call execute in the loaded Worker's own VM.
class LoadedFacet {
  #source: LoadedClass;
  #path: string;
  #token = crypto.randomUUID();
  #id: FacetId;
  constructor(source: LoadedClass, path: string, id: FacetId) {
    this.#source = source;
    this.#path = path;
    this.#id = id;
  }
  async #destination() {
    __blade_facet(this.#path, "grant", this.#token);
    const { entrypoint, props, target } = this.#source;
    const id = this.#id;
    const facet = { token: this.#token, id: String(id), named: typeof id !== "string",
      name: id instanceof DurableObjectId ? id.name : undefined };
    return { to: await target(), service: { entrypoint, props, facet } };
  }
  async fetch(request: Request) {
    const { to, service } = await this.#destination();
    return _fetch(to, request, service);
  }
  async rpc(method: string, args: unknown[]) {
    const { to, service } = await this.#destination();
    return _rpcCall({ t: "req", id: 0, kind: "rpc", to, method, ...service }, args);
  }
}

const _loadedActor = (head: FrameHead): FacetActor => {
  const f = head.facet;
  if (!f || typeof f !== "object" || !("token" in f) || typeof f.token !== "string" ||
      !("id" in f) || typeof f.id !== "string") throw new TypeError("Invalid loaded facet");
  const token = f.token;
  let actor = _loadedActors.get(token);
  if (!actor) {
    const id = "named" in f && f.named ? new DurableObjectId(f.id, "name" in f && typeof f.name === "string" ? f.name : undefined) : f.id;
    const Class = _exportedClass(String(head.entrypoint || "default"));
    const props = typeof head.props === "string" ? _decode(head.props) : {};
    actor = new FacetActor(_rootGate, id, token, [], () => ({ class: Class }), () => { _loadedActors.delete(token); }, props);
    _loadedActors.set(token, actor);
  }
  return actor;
};

const _workerLoader = (binding: string) => {
  const cache = new Map<string, Promise<string>>();
  const get = (id: string | null, getCode: () => LoaderCode | Promise<LoaderCode>) => {
    const address = (): Promise<string> => {
      const known = id === null ? undefined : cache.get(id);
      const load = () => Promise.resolve().then(getCode).then((code) => _loadWorker(binding, code));
      const ready = known ? known.then(async (to) => {
        const { head } = await _call((id) => _send({ t: "req", to, kind: "probe", id }));
        return head.live ? to : load();
      }) : load();
      if (id !== null) {
        cache.delete(id);
        cache.set(id, ready);
        if (cache.size > 32) cache.delete(cache.keys().next().value ?? "");
        ready.catch(() => { if (cache.get(id) === ready) cache.delete(id); });
      }
      return ready;
    };
    let current: Promise<string> | undefined;
    const target = () => id === null ? (current ??= address()) : address();
    return {
      getDurableObjectClass(name = "", options?: { props?: unknown }) {
        const handle = {};
        const props = options?.props === undefined ? undefined : _encode(options.props);
        _loadedClasses.set(handle, { target, entrypoint: name, props });
        return handle;
      },
      getEntrypoint(name = "", options?: { props?: unknown; limits?: { cpuMs?: number; subrequests?: number } }) {
        const service: ServiceOptions = { entrypoint: name };
        if (options?.props !== undefined) service.props = _encode(options.props);
        const endpoint = { head: async () => ({ t: "req", kind: "rpc", to: await target(), ...service }) };
        return _rpcProxy({
          [Symbol.dispose]() {},
          async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
            const request = input instanceof Request && init === undefined ? input : new Request(input, init);
            return _fetch(await target(), request, service);
          },
        }, (name) => _rpcProperty(endpoint, name));
      },
      [Symbol.dispose]() {},
    };
  };
  return { get, load: (code: LoaderCode) => get(null, () => code) };
};

let _outbound: { fetch: (input: Request) => Promise<Response> } | null | undefined;
const _outboundDenied = () => new Error("This Worker has no outbound network access.");
