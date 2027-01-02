// Cloudflare Containers API exposed on `this.ctx.container` inside Durable Objects
// configured under `containers` in `wrangler.json`. Backed by Firecracker microVMs
// managed by the `blade container` process over `virtio-vsock`.

interface ContainerConfigEntry {
  class_name: string;
  name: string;
  image: string;
  images: Record<string, string>;
  max_instances: number;
  instance_type: string;
  vcpu_count: number;
  memory_mib: number;
  disk_mib: number;
}

interface ContainerStartOptions {
  image?: string;
  name?: string;
  instance?: unknown;
  entrypoint?: string[];
  cmd?: string[];
  env?: Record<string, string>;
  enableInternet?: boolean;
  inactivityTimeoutMs?: number;
}

interface ContainerExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

interface ContainerExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

type ContainerInterceptFetcher =
  | { fetch(request: Request): Response | Promise<Response> }
  | ((request: Request) => Response | Promise<Response>);

const _containerConfigs = new Map<string, ContainerConfigEntry>();
const _containerInstances = new Map<string, DurableObjectContainer>();

async function _dispatchContainerIntercept(
  cls: string,
  obj: string,
  request: Request,
): Promise<Response | null> {
  const inst = _containerInstances.get(`${cls}:${obj}`);
  if (!inst) return null;
  return inst._invokeInterceptor(request);
}

const _containerRpc = async (head: Record<string, unknown>, payload?: Uint8Array | null): Promise<FrameAnswer> => {
  return _call((id) => {
    _send({ t: "req", id, to: "container", kind: "container", ...head }, payload ?? null);
  });
};

class DurableObjectContainerPort {
  #cls: string;
  #obj: string;
  #port: number;
  #waitReady: () => Promise<void>;
  constructor(cls: string, obj: string, port: number, waitReady: () => Promise<void>) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError("Container TCP port must be an integer between 1 and 65535.");
    }
    this.#cls = cls;
    this.#obj = obj;
    this.#port = port;
    this.#waitReady = waitReady;
  }
  async fetch(input: string | Request | URL, init?: RequestInit): Promise<Response> {
    await this.#waitReady();
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const parsed = new URL(request.url);
    const path = (parsed.pathname || "/") + (parsed.search || "");
    const headers: [string, string][] = [];
    request.headers.forEach((value, name) => { headers.push([name, value]); });
    let body: Uint8Array | null = null;
    if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
      const ab = await request.arrayBuffer();
      if (ab.byteLength > 0) body = new Uint8Array(ab);
    }
    const answer = await _containerRpc({
      op: "fetch",
      cls: this.#cls,
      obj: this.#obj,
      port: this.#port,
      method: request.method,
      path,
      headers,
    }, body);
    const status = typeof answer.head.status === "number" ? answer.head.status : 502;
    const respHeaders = new Headers();
    if (Array.isArray(answer.head.headers)) {
      for (const pair of answer.head.headers) {
        if (Array.isArray(pair) && pair.length >= 2) respHeaders.append(String(pair[0]), String(pair[1]));
      }
    }
    const rawBody = answer.payload ? new TextEncoder().encode(answer.payload) : null;
    const out = status === 204 || status === 304 || request.method === "HEAD" ? null : rawBody;
    return new Response(out, { status, headers: respHeaders });
  }
}

class DurableObjectContainer {
  #cls: string;
  #obj: string;
  #cfg: ContainerConfigEntry;
  #running = false;
  #startPromise: Promise<void> | null = null;
  #interceptors = new Map<string, ContainerInterceptFetcher>();
  #catchAllInterceptor: ContainerInterceptFetcher | null = null;
  readonly images: Record<string, string>;
  constructor(cls: string, obj: string, cfg: ContainerConfigEntry) {
    this.#cls = cls;
    this.#obj = obj;
    this.#cfg = cfg;
    this.images = Object.freeze({ ...cfg.images });
    _containerInstances.set(`${cls}:${obj}`, this);
  }
  get running(): boolean { return this.#running; }
  start(options?: ContainerStartOptions): void {
    const opts = options ?? {};
    const named = opts.name ? this.#cfg.images[opts.name] : undefined;
    const image = opts.image ?? named ?? this.#cfg.image ?? this.#cfg.images.app ?? this.#cfg.images.base ?? "";
    if (!image) throw new Error("Container has no configured image.");
    this.#running = true;
    this.#startPromise = _containerRpc({
      op: "start",
      cls: this.#cls,
      obj: this.#obj,
      image,
      entrypoint: opts.entrypoint ?? [],
      cmd: opts.cmd ?? [],
      env: opts.env ?? {},
      enableInternet: Boolean(opts.enableInternet),
      vcpu: this.#cfg.vcpu_count,
      mem_mib: this.#cfg.memory_mib,
      disk_mib: this.#cfg.disk_mib,
      inactivityTimeoutMs: opts.inactivityTimeoutMs,
    }).then(() => {
      this.#running = true;
    }, (err) => {
      this.#running = false;
      throw err;
    });
  }
  async monitor(): Promise<void> {
    if (this.#startPromise) await this.#startPromise;
    await _containerRpc({ op: "monitor", cls: this.#cls, obj: this.#obj });
    this.#running = false;
  }
  signal(signal: number | string): void {
    void _containerRpc({ op: "signal", cls: this.#cls, obj: this.#obj, signal: String(signal) });
  }
  async destroy(_error?: unknown): Promise<void> {
    this.#running = false;
    this.#startPromise = null;
    await _containerRpc({ op: "destroy", cls: this.#cls, obj: this.#obj });
  }
  async setInactivityTimeout(durationMs: number | bigint): Promise<void> {
    const ms = Math.max(0, Math.floor(Number(durationMs)));
    await _containerRpc({ op: "timeout", cls: this.#cls, obj: this.#obj, ms });
  }
  async snapshotContainer(options?: { name?: string }): Promise<{ id: string; size: number; name?: string }> {
    if (this.#startPromise) await this.#startPromise;
    const answer = await _containerRpc({ op: "snapshot", cls: this.#cls, obj: this.#obj, name: options?.name ?? "" });
    const parsed = answer.payload ? JSON.parse(answer.payload) as { id?: string; size?: number; name?: string } : {};
    return { id: String(parsed.id ?? ""), size: Number(parsed.size ?? 0), name: parsed.name };
  }
  async restoreSnapshot(snapshotId: string): Promise<{ ok: boolean; cid: number; snapshotId: string }> {
    const clean = String(snapshotId ?? "").trim();
    if (!clean) throw new TypeError("container.restoreSnapshot requires a snapshotId.");
    if (this.#startPromise) await this.#startPromise;
    const answer = await _containerRpc({ op: "restore", cls: this.#cls, obj: this.#obj, id: clean });
    const parsed = answer.payload ? JSON.parse(answer.payload) as { ok?: boolean; cid?: number; snapshotId?: string } : {};
    this.#running = Boolean(parsed.ok);
    return { ok: Boolean(parsed.ok), cid: Number(parsed.cid ?? 0), snapshotId: String(parsed.snapshotId ?? clean) };
  }
  async inspect(): Promise<null> {
    if (this.#startPromise) await this.#startPromise;
    await _containerRpc({ op: "inspect", cls: this.#cls, obj: this.#obj });
    return null;
  }
  async logs(tailBytes = 16384): Promise<string> {
    if (this.#startPromise) await this.#startPromise;
    const answer = await _containerRpc({ op: "logs", cls: this.#cls, obj: this.#obj, tail: Math.max(256, Math.floor(tailBytes)) });
    const parsed = answer.payload ? JSON.parse(answer.payload) as { logs?: string } : {};
    return String(parsed.logs ?? "");
  }
  async exec(command: string[], options?: ContainerExecOptions): Promise<ContainerExecResult> {
    if (!Array.isArray(command) || command.length === 0) {
      throw new TypeError("container.exec requires a non-empty command array.");
    }
    if (this.#startPromise) await this.#startPromise;
    const opts = options ?? {};
    const answer = await _containerRpc({
      op: "exec",
      cls: this.#cls,
      obj: this.#obj,
      cmd: command.map(String),
      cwd: opts.cwd ?? "",
      env: opts.env ?? {},
      timeoutMs: opts.timeoutMs ?? 30_000,
    });
    const parsed = answer.payload ? JSON.parse(answer.payload) as Partial<ContainerExecResult> : {};
    return {
      exitCode: Number(parsed.exitCode ?? -1),
      stdout: String(parsed.stdout ?? ""),
      stderr: String(parsed.stderr ?? ""),
    };
  }
  interceptOutboundHttp(host: string, fetcher: ContainerInterceptFetcher): void {
    const clean = String(host).trim().toLowerCase();
    if (!clean) throw new TypeError("interceptOutboundHttp requires a host.");
    if (typeof fetcher !== "function" && (!fetcher || typeof fetcher.fetch !== "function")) {
      throw new TypeError("interceptOutboundHttp requires a Fetcher or fetch function.");
    }
    this.#interceptors.set(clean, fetcher);
    void _containerRpc({ op: "intercept", cls: this.#cls, obj: this.#obj, host: clean });
  }
  interceptAllOutboundHttp(fetcher: ContainerInterceptFetcher): void {
    if (typeof fetcher !== "function" && (!fetcher || typeof fetcher.fetch !== "function")) {
      throw new TypeError("interceptAllOutboundHttp requires a Fetcher or fetch function.");
    }
    this.#catchAllInterceptor = fetcher;
    void _containerRpc({ op: "intercept-all", cls: this.#cls, obj: this.#obj });
  }
  async setEgressSecret(host: string, header: string, value: string): Promise<void> {
    const cleanHost = String(host).trim().toLowerCase();
    const cleanHeader = String(header).trim();
    if (!cleanHost || !cleanHeader) {
      throw new TypeError("setEgressSecret requires non-empty host and header.");
    }
    if (this.#startPromise) await this.#startPromise;
    await _containerRpc({
      op: "egress-secret",
      cls: this.#cls,
      obj: this.#obj,
      host: cleanHost,
      header: cleanHeader,
      value: String(value),
    });
  }
  async _invokeInterceptor(request: Request): Promise<Response | null> {
    const host = new URL(request.url).hostname.toLowerCase();
    let handler = this.#interceptors.get(host) ?? null;
    if (!handler) {
      for (const [pattern, fn] of this.#interceptors.entries()) {
        if (pattern.startsWith("*.") && (host === pattern.slice(2) || host.endsWith(pattern.slice(1)))) {
          handler = fn;
          break;
        }
      }
    }
    if (!handler) handler = this.#catchAllInterceptor;
    if (!handler) return null;
    return typeof handler === "function" ? await handler(request) : await handler.fetch(request);
  }
  getTcpPort(port: number): DurableObjectContainerPort {
    return new DurableObjectContainerPort(this.#cls, this.#obj, port, async () => {
      if (this.#startPromise) await this.#startPromise;
    });
  }
}
