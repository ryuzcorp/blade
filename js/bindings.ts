class WrappedBinding {}
_setTag(WrappedBinding.prototype, "WrappedBinding");

// What `env` holds, by the `type` that cell/app.blood gives each binding. `value` is its entry in
// wrangler.json, or the variable itself.
const _exportedClass = (name: string): ObjectClass => {
  const Class = _app?.[name];
  if (!_app || !Object.hasOwn(_app, name) || typeof Class !== "function" || !Class.prototype) {
    throw new Error("The main module does not export a Durable Object class " + name);
  }
  return Class as ObjectClass;
};

interface ServiceOptions {
  entrypoint: string;
  props?: string;
}

// The clone belongs to the stub. Each invocation gets its own decoding of it.
const _makeServiceStub = (to: string, entrypoint: string, props?: unknown) => {
  const service: ServiceOptions = { entrypoint };
  if (props !== undefined) service.props = _encode(props);
  const send = async (kind: "scheduled" | "queue", method: string, args: unknown[]): Promise<unknown> => {
    const { head, payload } = await _call((id) => {
      _sendText({ t: "req", id, to, kind, method, ...service }, _encode(args));
    });
    return _decode(await _textOf(head, payload));
  };
  const canceled = "The RPC call was canceled because its promise was disposed.";
  const binding = { $: "service", to, ...service };
  const stub = Object.assign(new Fetcher(binding), {
    scheduled: (options?: { cron?: unknown; scheduledTime?: unknown }): Promise<unknown> => {
      const cron = options?.cron === undefined ? "" : String(options.cron);
      const rawTime = options?.scheduledTime;
      const scheduledTime = rawTime instanceof Date ? rawTime.getTime() : rawTime === undefined ? Date.now() : Number(rawTime);
      const extra = _hasExtraHandlers();
      const run = async (): Promise<unknown> => {
        const result = await send("scheduled", "scheduled", [cron, scheduledTime]);
        return extra ? result : undefined;
      };
      const msg = extra ? "The scheduled() call was canceled because its promise was disposed." : canceled;
      return extra && !_rpcDisposeCancels() ? run() : _disposableCall(run, msg);
    },
  });
  if (_hasExtraHandlers()) {
    const queue = (name: unknown, messages: unknown) => {
      const args = _queueArgs(name, messages);
      const run = () => send("queue", "queue", args);
      return _rpcDisposeCancels() ? _disposableCall(run, "The queue() call was canceled because its promise was disposed.") : run();
    };
    Object.assign(stub, { queue });
  }
  const endpoint = { head: { t: "req", kind: "rpc", to, ...service } };
  return _bindingProxy(_rpcProxy(stub, (name) => _rpcProperty(endpoint, name)), binding);
};

const _mtlsFetcher = (certificateId: string) => ({
  connect(address: string | SocketAddressInput, options?: SocketOptionsInput): Socket {
    if (_outbound !== undefined) throw _outboundDenied();
    return _dial(address, options, undefined, certificateId);
  },
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = _fetchRequest(input, init);
    if (!request.url.startsWith("https://")) throw new TypeError("mTLS requires HTTPS");
    return _fetch("net", request, { certificateId });
  },
});

interface DatabaseAddress {
  id: string;
  host: string;
  ip: string;
  password: string;
  port: number;
}

// A fresh address for each invocation, shared by every read of the binding in it.
const _startupDatabases = new Map<string, DatabaseAddress>();
const _hyperdrive = ({ id, database }: { id: string; database?: { name: string; mysql: boolean } }) => {
  const port = database?.mysql ? 3306 : 5432;
  const name = database?.name ?? "hyperdrive";
  const address = (): DatabaseAddress => {
    const event = _event();
    const addresses = event ? event.hyperdrive ??= new Map() : _startupDatabases;
    const known = addresses.get(id);
    if (known) return known;
    const host = crypto.randomUUID() + ".hyperdrive.local";
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const ip = [bytes[0] | 240, bytes[1], bytes[2], bytes[3]].join(".");
    const fresh = { id, host, ip, port, password: crypto.randomUUID() };
    addresses.set(id, fresh);
    return fresh;
  };
  return {
    get host() { return address().host; },
    get ip() { return address().ip; },
    get port() { return port; },
    get user() { return "hyperdrive"; },
    get database() { return name; },
    get password() { return address().password; },
    get connectionString() {
      const { host, password } = address();
      return (database?.mysql ? "mysql" : "postgres") + "://hyperdrive:" + password + "@" + host + ":" + port + "/" + encodeURIComponent(name);
    },
    connect(): Socket { return _connect({ hostname: address().host, port }); },
  };
};

const _BINDINGS: Record<string, (value: never) => unknown> = {
  mtls: _mtlsFetcher,
  hyperdrive: _hyperdrive,
  loader: _workerLoader,
  var: (value: unknown): unknown => value,
  oidc_tokens(value: { binding?: unknown; audience?: unknown; alg?: unknown; worker?: unknown; version?: unknown }): unknown {
    const binding = typeof value?.binding === "string" ? value.binding : "oidc_tokens";
    const audience = typeof value?.audience === "string" ? value.audience : "";
    const alg = typeof value?.alg === "string" ? value.alg : "ES256";
    const worker = typeof value?.worker === "string" ? value.worker : "";
    const version = typeof value?.version === "string" ? value.version : "";
    return {
      getToken: async (): Promise<string> => {
        // The host answers JSON, which the engine hands over as a value: no parsing.
        const answer = __blade_oidc("getToken", binding, audience, alg, worker, version);
        if (answer && typeof answer.token === "string") return answer.token;
        throw new Error(
          answer && typeof answer.error === "string" ? `env.${binding}.getToken(): ${answer.error}` : `env.${binding}.getToken() failed`,
        );
      },
    };
  },
  federated_credentials(value: { binding?: unknown }): unknown {
    const binding = typeof value?.binding === "string" ? value.binding : "federated_credentials";
    return {
      // The cell resolves the binding from the Worker's own config, mints
      // the federated JWT, and attaches both for the egress process, which
      // exchanges and signs host-side. The provider answers as-is: a
      // federated binding never follows a redirect.
      fetch: (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const request = _fetchRequest(input, init);
        return _fetch("net", request, { kind: "federated", binding });
      },
    };
  },
  artifacts(value: { binding?: unknown; namespace?: unknown }): unknown {
    const binding = typeof value?.binding === "string" ? value.binding : "artifacts";
    const namespace = typeof value?.namespace === "string" ? value.namespace : "";
    return new Artifacts(_artifactsKey, binding, namespace);
  },
  object({ class_name, script_name }: { class_name: string; script_name: string }): unknown {
    // The program, and with it the class, loads after its environment.
    return new DurableObjectNamespace(class_name, script_name ? undefined : () => _exportedClass(class_name).prototype instanceof DurableObject);
  },
  service({ service, entrypoint, props }: { service: string; entrypoint: string; props: object }): unknown {
    return _makeServiceStub(service ? "service:" + service : _localWorker, entrypoint, props);
  },
};

// Artifacts: the Workers repository surface over the node's own store. One namespace is one `$D1`
// object (`artifacts/<namespace>`, granted with the binding), and every operation below runs its
// statements in a single D1 batch: one transaction, the compare-and-swap that keeps concurrent
// writers from interleaving. Pushes land through the smart-HTTP the object serves
// (js/system/artifacts.ts); reads resolve the pushed `artifact_objects` here. Tokens mint rows
// the object checks per repo, forks copy ref pointers over shared content-addressed bytes, and
// imports cross to the object, where the protocol engine owns pack parsing.
const _artifactsKey = Symbol("Artifacts");

class ArtifactsError extends Error {
  code: string;
  numericCode: number;
  constructor(error: { message?: unknown; code?: unknown; numericCode?: unknown }) {
    super(typeof error.message === "string" ? error.message : "Artifacts operation failed");
    this.name = "ArtifactsError";
    this.code = typeof error.code === "string" ? error.code : "INTERNAL_ERROR";
    this.numericCode = typeof error.numericCode === "number" ? error.numericCode : 10400;
  }
}

const _artifactsCodes: Record<string, { code: string; numericCode: number }> = {
  invalid_input: { code: "INVALID_INPUT", numericCode: 10100 },
  invalid_repo_name: { code: "INVALID_REPO_NAME", numericCode: 10101 },
  invalid_ttl: { code: "INVALID_TTL", numericCode: 10103 },
  invalid_url: { code: "INVALID_URL", numericCode: 10104 },
  branch_not_found: { code: "BRANCH_NOT_FOUND", numericCode: 10105 },
  not_found: { code: "NOT_FOUND", numericCode: 10200 },
  already_exists: { code: "ALREADY_EXISTS", numericCode: 10201 },
  fork_failed: { code: "FORK_FAILED", numericCode: 10300 },
  import_failed: { code: "IMPORT_FAILED", numericCode: 10301 },
  import_in_progress: { code: "IMPORT_IN_PROGRESS", numericCode: 10302 },
  fork_in_progress: { code: "FORK_IN_PROGRESS", numericCode: 10303 },
  create_in_progress: { code: "CREATE_IN_PROGRESS", numericCode: 10304 },
  memory_limit: { code: "MEMORY_LIMIT", numericCode: 10402 },
  internal: { code: "INTERNAL_ERROR", numericCode: 10400 },
};

const _artifactsError = (kind: string, message: string): ArtifactsError => {
  const code = _artifactsCodes[kind] ?? _artifactsCodes.internal;
  return new ArtifactsError({ message: `${code.code}: ${message}`, code: code.code, numericCode: code.numericCode });
};

const _isAlnum = (code: number): boolean =>
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
const _isSlugTail = (code: number): boolean =>
  _isAlnum(code) || code === 46 || code === 95 || code === 45;

const _checkRepoName = (name: unknown): string => {
  if (typeof name !== "string" || name.length < 1 || name.length > 100 || !_isAlnum(name.charCodeAt(0))) {
    throw _artifactsError("invalid_repo_name", `invalid repository name ${JSON.stringify(name)}: start with a letter or digit and use only letters, digits, '.', '_' and '-'`);
  }
  for (let i = 1; i < name.length; i++) {
    if (!_isSlugTail(name.charCodeAt(i))) {
      throw _artifactsError("invalid_repo_name", `invalid repository name ${JSON.stringify(name)}: start with a letter or digit and use only letters, digits, '.', '_' and '-'`);
    }
  }
  return name;
};

const _checkBranchName = (branch: unknown): string => {
  if (typeof branch !== "string" || branch.length === 0 || branch.length > 255) {
    throw _artifactsError("invalid_input", `invalid branch name ${JSON.stringify(branch)}`);
  }
  if (branch === "HEAD" || branch.startsWith("-") || branch.endsWith(".")) {
    throw _artifactsError("invalid_input", `invalid branch name ${JSON.stringify(branch)}`);
  }
  for (let i = 0; i < branch.length; i++) {
    const code = branch.charCodeAt(i);
    if (code < 32 || code === 127 || code === 32 || code === 126 || code === 94 || code === 58 ||
      code === 63 || code === 42 || code === 91 || code === 92) {
      throw _artifactsError("invalid_input", `invalid branch name ${JSON.stringify(branch)}`);
    }
  }
  if (branch.includes("..") || branch.includes("@{")) {
    throw _artifactsError("invalid_input", `invalid branch name ${JSON.stringify(branch)}`);
  }
  for (const component of branch.split("/")) {
    if (component === "" || component.startsWith(".") || component.endsWith(".lock")) {
      throw _artifactsError("invalid_input", `invalid branch name ${JSON.stringify(branch)}`);
    }
  }
  return branch;
};

const _checkOid = (hash: unknown): string => {
  if (typeof hash !== "string" || hash.length !== 40) {
    throw _artifactsError("invalid_input", `invalid object id ${JSON.stringify(hash)}`);
  }
  for (let i = 0; i < 40; i++) {
    const code = hash.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) {
      throw _artifactsError("invalid_input", `invalid object id ${JSON.stringify(hash)}`);
    }
  }
  return hash;
};

const _checkRef = (reference: unknown): string => {
  if (typeof reference !== "string" || reference === "" || reference.startsWith("-")) {
    throw _artifactsError("invalid_input", `invalid ref ${JSON.stringify(reference)}`);
  }
  for (let i = 0; i < reference.length; i++) {
    const code = reference.charCodeAt(i);
    if (code === 0 || code === 10 || code === 13) {
      throw _artifactsError("invalid_input", `invalid ref ${JSON.stringify(reference)}`);
    }
  }
  return reference;
};

const _checkRepoPath = (path: unknown): string => {
  if (typeof path !== "string" || path === "" || path.startsWith("/") || path.endsWith("/")) {
    throw _artifactsError("invalid_input", `invalid repository path ${JSON.stringify(path)}`);
  }
  if (path.includes("\\")) throw _artifactsError("invalid_input", `invalid repository path ${JSON.stringify(path)}`);
  for (let i = 0; i < path.length; i++) {
    if (path.charCodeAt(i) === 0) throw _artifactsError("invalid_input", `invalid repository path ${JSON.stringify(path)}`);
  }
  for (const component of path.split("/")) {
    if (component === "" || component === "." || component === "..") {
      throw _artifactsError("invalid_input", `invalid repository path ${JSON.stringify(path)}`);
    }
  }
  return path;
};

const _ARTIFACTS_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS artifact_repos(name TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, description TEXT, default_branch TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_push_at TEXT, source TEXT, read_only INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ready')",
  "CREATE TABLE IF NOT EXISTS artifact_refs(repo_id TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (repo_id, name))",
  "CREATE TABLE IF NOT EXISTS artifact_blobs(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, bytes BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS artifact_objects(sha TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, content BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS artifact_tokens(id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, secret_hash TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS artifact_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, repo_id TEXT NOT NULL, ref TEXT NOT NULL, old TEXT NOT NULL, new TEXT NOT NULL, dedup TEXT NOT NULL UNIQUE, at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS artifact_cursor(repo_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS artifact_config(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
];

// Git object parsing for binding reads: the worker scope has no gitproto, so the two
// shapes reads need (commit headers, tree entries) parse here, minimally.
const _artCommitHeads = (content: Uint8Array): { tree: string; parents: string[]; message: string } => {
  const text = new TextDecoder().decode(content);
  const blank = text.indexOf("\n\n");
  const head = blank < 0 ? text : text.slice(0, blank);
  let tree = "";
  const parents: string[] = [];
  for (const line of head.split("\n")) {
    if (line.startsWith("tree ")) tree = line.slice(5).trim();
    else if (line.startsWith("parent ")) parents.push(line.slice(7).trim());
  }
  return { tree, parents, message: blank < 0 ? "" : text.slice(blank + 2) };
};

const _artTreeEntries = (content: Uint8Array): { mode: string; name: string; hash: string; kind: string }[] => {
  const entries: { mode: string; name: string; hash: string; kind: string }[] = [];
  const text = new TextDecoder();
  let at = 0;
  while (at < content.length) {
    let space = at;
    while (space < content.length && content[space] !== 32) space++;
    if (space >= content.length) throw _artifactsError("internal", "stored tree is corrupt");
    const mode = text.decode(content.subarray(at, space));
    let nul = space + 1;
    while (nul < content.length && content[nul] !== 0) nul++;
    if (nul + 21 > content.length) throw _artifactsError("internal", "stored tree is corrupt");
    const name = text.decode(content.subarray(space + 1, nul));
    const hash = [...content.subarray(nul + 1, nul + 21)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const kind = mode === "40000" || mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
    entries.push({ mode: mode.padStart(6, "0"), name, hash, kind });
    at = nul + 21;
  }
  return entries;
};

const _artBytes = (value: unknown): Uint8Array => {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  throw _artifactsError("internal", "stored object has an unreadable encoding");
};

const _artCheckTtl = (raw: unknown): number => {
  if (raw === undefined || raw === null) return 86400;
  const ttl = typeof raw === "number" ? raw : typeof raw === "string" && raw !== "" ? Number(raw) : NaN;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 3153600) {
    throw _artifactsError("invalid_ttl", "ttl must be between 60 and 3153600 seconds");
  }
  return ttl;
};

const _artMintRow = async (db: D1Database, repoId: string, scope: string, ttl: number): Promise<{ id: string; token: string; expires_at: number; created_at: string }> => {
  const id = crypto.getRandomValues(new Uint8Array(8)).toHex();
  const secret = crypto.getRandomValues(new Uint8Array(20)).toHex();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))).toHex();
  const at = _artifactNow();
  const expires = at.unix + ttl;
  await db.batch([
    db.prepare("INSERT INTO artifact_tokens(id, repo_id, secret_hash, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, repoId, hash, scope, expires, at.iso),
  ]);
  return { id, token: `art_v2_${id}_${secret}?expires=${expires}`, expires_at: expires, created_at: at.iso };
};

const _ARTIFACTS_LIST_DEFAULT = 50;
const _ARTIFACTS_LIST_MAX = 200;
const _ARTIFACTS_REFS_MAX = 100;
const _ARTIFACTS_TREE_MAX = 1000;
const _ARTIFACTS_TREE_DEPTH_MAX = 64;
const _ARTIFACTS_CONTENT_MAX = 33554432;

const _b64urlEncode = (text: string): string =>
  btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const _b64urlDecode = (cursor: string): string => {
  const padded = cursor.replaceAll("-", "+").replaceAll("_", "/");
  return atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
};

const _listCursor = (offset: number): string => _b64urlEncode(`offset:${offset}`);
const _decodeListCursor = (cursor: unknown): number => {
  if (cursor === undefined) return 0;
  if (typeof cursor !== "string") throw _artifactsError("invalid_input", "invalid cursor");
  let text = "";
  try { text = _b64urlDecode(cursor); } catch { throw _artifactsError("invalid_input", "invalid cursor"); }
  const offset = text.startsWith("offset:") ? Number(text.slice("offset:".length)) : NaN;
  if (!Number.isInteger(offset) || offset < 0) throw _artifactsError("invalid_input", "invalid cursor");
  return offset;
};

const _refsCursor = (prefix: string, offset: number): string =>
  _b64urlEncode(JSON.stringify({ prefix, offset }));
const _decodeRefsCursor = (cursor: unknown, prefix: string): number => {
  if (cursor === undefined) return 0;
  if (typeof cursor !== "string") throw _artifactsError("invalid_input", "invalid listRefs cursor");
  let value: { prefix?: unknown; offset?: unknown } = {};
  try { value = JSON.parse(_b64urlDecode(cursor)); } catch { throw _artifactsError("invalid_input", "invalid listRefs cursor"); }
  if (typeof value !== "object" || value === null || value.prefix !== prefix) {
    throw _artifactsError("invalid_input", "invalid listRefs cursor");
  }
  const rawOffset: unknown = value.offset;
  if (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0) {
    throw _artifactsError("invalid_input", "invalid listRefs cursor");
  }
  return rawOffset;
};

interface _ArtifactRow {
  name: string;
  id: string;
  description: string | null;
  default_branch: string;
  created_at: string;
  updated_at: string;
  last_push_at: string | null;
  source: string | null;
  read_only: number;
  status: string;
}

const _artifactNow = (): { iso: string; unix: number } => {
  const ms = Date.now();
  return { iso: new Date(ms).toISOString().replace(/\.\d+Z$/, "Z"), unix: Math.floor(ms / 1000) };
};

const _artifactNewId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return "repo_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
};

const _progressError = (status: string): never => {
  if (status === "creating") throw _artifactsError("create_in_progress", "repository is still being created");
  if (status === "importing") throw _artifactsError("import_in_progress", "repository is still being imported");
  if (status === "forking") throw _artifactsError("fork_in_progress", "repository is still being forked");
  throw _artifactsError("internal", `unknown repository status ${JSON.stringify(status)}`);
};

const _requireRow = (row: _ArtifactRow | null, name: string): _ArtifactRow => {
  if (row === null) throw _artifactsError("not_found", `repository ${JSON.stringify(name)} was not found`);
  if (row.status !== "ready") throw _progressError(row.status);
  return row;
};

interface _ArtifactsStub {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

class Artifacts {
  #binding: string;
  #namespace: string;
  #stub: _ArtifactsStub;
  #db: D1Database;
  constructor(key: symbol, binding: string, namespace: string) {
    if (key !== _artifactsKey) throw new TypeError("Illegal constructor");
    this.#binding = binding;
    this.#namespace = namespace;
    const stub = _systemStub("$D1", `artifacts/${namespace}`, ["query", "script", "dump"]);
    this.#stub = stub;
    this.#db = new D1Database(stub);
  }
  #schema(): D1PreparedStatement[] {
    return _ARTIFACTS_SCHEMA.map((sql) => this.#db.prepare(sql));
  }
  async create(name: unknown, opts?: unknown): Promise<unknown> {
    const repo = _checkRepoName(name);
    const options = opts === undefined ? {} : opts;
    if (typeof options !== "object" || options === null) {
      throw _artifactsError("invalid_input", "invalid repo options");
    }
    const { description = null, setDefaultBranch, readOnly = false } = options as {
      description?: unknown; setDefaultBranch?: unknown; readOnly?: unknown;
    };
    if (description !== null && typeof description !== "string") {
      throw _artifactsError("invalid_input", 'invalid repo options: "description" must be a string');
    }
    const defBranch = setDefaultBranch == null ? "main" : _checkBranchName(setDefaultBranch);
    if (readOnly !== false && readOnly !== true) {
      throw _artifactsError("invalid_input", 'invalid repo options: "readOnly" must be a boolean');
    }
    const existing = await this.#db.batch([
      ...this.#schema(),
      this.#db.prepare("SELECT * FROM artifact_repos WHERE name = ?").bind(repo),
    ]);
    const row = (existing.at(-1) as D1Result).results[0] as unknown as _ArtifactRow | undefined;
    if (row !== undefined) {
      if (row.status !== "ready") throw _progressError(row.status);
      throw _artifactsError("already_exists", `repository ${JSON.stringify(repo)} already exists`);
    }
    const id = _artifactNewId();
    const at = _artifactNow();
    try {
      await this.#db.batch([
        this.#db.prepare(
          "INSERT INTO artifact_repos(name, id, description, default_branch, created_at, updated_at, last_push_at, source, read_only, status) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'ready')",
        ).bind(repo, id, description, defBranch, at.iso, at.iso, readOnly ? 1 : 0),
      ]);
    } catch (e) {
      if (/unique|primary key|constraint/i.test((e as Error)?.message ?? "")) {
        throw _artifactsError("already_exists", `repository ${JSON.stringify(repo)} already exists`);
      }
      throw e;
    }
    // Creation mints the first token beside the row: write scope, thirty days, the only
    // credential the repository holds until the worker mints more.
    const initial = await _artMintRow(this.#db, id, "write", 2592000);
    return {
      id,
      name: repo,
      description,
      default_branch: defBranch,
      remote: `/git/${this.#namespace}/${repo}.git`,
      token: initial.token,
    };
  }
  async get(name: unknown): Promise<ArtifactsRepo> {
    const repo = _checkRepoName(name);
    const answers = await this.#db.batch([
      ...this.#schema(),
      this.#db.prepare("SELECT * FROM artifact_repos WHERE name = ?").bind(repo),
    ]);
    const row = (answers.at(-1) as D1Result).results[0] as unknown as _ArtifactRow | undefined ?? null;
    _requireRow(row, repo);
    return new ArtifactsRepo(_artifactsKey, this.#binding, this.#namespace, repo, this.#db, this.#stub);
  }
  async list(opts?: unknown): Promise<unknown> {
    const options = (typeof opts === "object" && opts !== null ? opts : {}) as { limit?: unknown; cursor?: unknown };
    const rawLimit = options.limit;
    const limit = typeof rawLimit === "number" && Number.isInteger(rawLimit) ? rawLimit : _ARTIFACTS_LIST_DEFAULT;
    if (limit < 1 || limit > _ARTIFACTS_LIST_MAX) {
      throw _artifactsError("invalid_input", `limit must be between 1 and ${_ARTIFACTS_LIST_MAX}`);
    }
    const offset = _decodeListCursor(typeof options.cursor === "string" || options.cursor === undefined ? options.cursor : undefined);
    const answers = await this.#db.batch([
      ...this.#schema(),
      this.#db.prepare("SELECT * FROM artifact_repos ORDER BY name"),
    ]);
    const rows = (answers.at(-1) as D1Result).results as unknown as _ArtifactRow[];
    const page = rows.slice(offset, offset + (limit as number));
    const out: Record<string, unknown> = {
      repos: page.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        default_branch: row.default_branch,
        created_at: row.created_at,
        updated_at: row.updated_at,
        last_push_at: row.last_push_at,
        source: row.source,
        read_only: row.read_only !== 0,
        status: row.status === "ready" ? "ready" : row.status === "forking" ? "forking" : "importing",
      })),
      total: rows.length,
    };
    if (offset + page.length < rows.length && page.length > 0) out.cursor = _listCursor(offset + page.length);
    return out;
  }
  async import(params?: unknown): Promise<unknown> {
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
      throw _artifactsError("invalid_input", "import requires { name, bundle }");
    }
    // Unchecked: the worker owns this object literal; the reads below validate each field.
    const shape = params as { name?: unknown; bundle?: unknown; source?: unknown };
    if (shape.source !== undefined) {
      const src = shape.source;
      const url = typeof src === "object" && src !== null && "url" in src ? src.url : undefined;
      if (typeof url !== "string" || (!url.startsWith("https://") && !url.startsWith("http://"))) {
        throw _artifactsError("invalid_url", `invalid source url ${JSON.stringify(url)}`);
      }
      throw _artifactsError("invalid_input", "only bundle imports are served; { source } stays invalid");
    }
    const repo = _checkRepoName(shape.name);
    const raw = shape.bundle;
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw instanceof Uint8Array ? raw : null;
    if (bytes === null) throw _artifactsError("invalid_input", "import requires bundle bytes");
    if (bytes.length > 1073741824) throw _artifactsError("memory_limit", "bundle is larger than 1 GiB");
    // Pack parsing lives in the system scope, so the bundle crosses to the object as
    // base64; the binding grant is the auth, and only an empty repository takes it.
    const res = await this.#stub.fetch(`http://artifacts/binding/repos/${encodeURIComponent(repo)}/import-bundle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundle: bytes.toBase64() }),
    });
    const out = await res.json() as unknown;
    if (!res.ok || typeof out !== "object" || out === null || !("imported" in out)) {
      const err = typeof out === "object" && out !== null && "message" in out ? String(out.message) : "bundle import failed";
      throw _artifactsError("import_failed", err);
    }
    return out;
  }
  async delete(name: unknown): Promise<boolean> {
    const repo = _checkRepoName(name);
    const answers = await this.#db.batch([
      ...this.#schema(),
      this.#db.prepare("SELECT id, status FROM artifact_repos WHERE name = ?").bind(repo),
      this.#db.prepare("DELETE FROM artifact_refs WHERE repo_id IN (SELECT id FROM artifact_repos WHERE name = ?)").bind(repo),
      this.#db.prepare("DELETE FROM artifact_repos WHERE name = ?").bind(repo),
    ]);
    const row = (answers[3] as D1Result).results[0] as unknown as { status?: unknown } | undefined ?? null;
    if (row === null) return false;
    if (row.status !== "ready") throw _progressError(row.status as string);
    return true;
  }
}

class ArtifactsRepo {
  #binding: string;
  #namespace: string;
  #name: string;
  #db: D1Database;
  #stub: _ArtifactsStub;
  constructor(key: symbol, binding: string, namespace: string, name: string, db: D1Database, stub: _ArtifactsStub) {
    if (key !== _artifactsKey) throw new TypeError("Illegal constructor");
    this.#binding = binding;
    this.#namespace = namespace;
    this.#name = name;
    this.#db = db;
    this.#stub = stub;
  }
  // One object row by sha, from the table the pushes fill.
  async #object(sha: string): Promise<{ type: string; content: Uint8Array } | null> {
    const answers = await this.#db.batch([
      this.#db.prepare("SELECT type, content FROM artifact_objects WHERE sha = ?").bind(sha),
    ]);
    const found = (answers.at(-1) as D1Result).results[0] as unknown as { type?: unknown; content?: unknown } | undefined;
    if (found === undefined || typeof found.type !== "string") return null;
    return { type: found.type, content: _artBytes(found.content) };
  }
  async #resolveRef(row: _ArtifactRow, ref: string): Promise<string | null> {
    if (/^[0-9a-f]{40}$/.test(ref)) {
      return await this.#object(ref) === null ? null : ref;
    }
    const target = ref === "HEAD" ? `refs/heads/${row.default_branch}` : ref;
    const answers = await this.#db.batch([
      this.#db.prepare("SELECT hash FROM artifact_refs WHERE repo_id = ? AND name = ?").bind(row.id, target),
    ]);
    const found = (answers.at(-1) as D1Result).results[0] as unknown as { hash?: unknown } | undefined;
    return typeof found?.hash === "string" ? found.hash : null;
  }
  async #repo(): Promise<_ArtifactRow> {
    const answers = await this.#db.batch([
      ..._ARTIFACTS_SCHEMA.map((sql) => this.#db.prepare(sql)),
      this.#db.prepare("SELECT * FROM artifact_repos WHERE name = ?").bind(this.#name),
    ]);
    const row = (answers.at(-1) as D1Result).results[0] as unknown as _ArtifactRow | undefined ?? null;
    return _requireRow(row, this.#name);
  }
  async info(): Promise<unknown> {
    const row = await this.#repo();
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      default_branch: row.default_branch,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_push_at: row.last_push_at,
      source: row.source,
      read_only: row.read_only !== 0,
      remote: `/git/${this.#namespace}/${this.#name}.git`,
    };
  }
  async createToken(scope?: unknown, ttl?: unknown): Promise<unknown> {
    const row = await this.#repo();
    const want = scope === undefined ? "write" : scope;
    if (want !== "read" && want !== "write") {
      throw _artifactsError("invalid_input", 'scope must be "read" or "write"');
    }
    const minted = await _artMintRow(this.#db, row.id, want, _artCheckTtl(ttl));
    return { id: minted.id, token: minted.token, scope: want, expires_at: minted.expires_at, created_at: minted.created_at };
  }
  async listTokens(): Promise<unknown> {
    const row = await this.#repo();
    const answers = await this.#db.batch([
      this.#db.prepare("SELECT id, scope, expires_at, created_at FROM artifact_tokens WHERE repo_id = ?").bind(row.id),
    ]);
    const results = (answers.at(-1) as D1Result).results as unknown as { id: string; scope: string; expires_at: number; created_at: string }[];
    return { tokens: results.map((t) => ({ id: t.id, scope: t.scope, expires_at: t.expires_at, created_at: t.created_at })) };
  }
  async revokeToken(tokenOrId?: unknown): Promise<boolean> {
    const row = await this.#repo();
    if (typeof tokenOrId !== "string" || tokenOrId === "") {
      throw _artifactsError("invalid_input", "revokeToken requires a token or id");
    }
    const m = /^art_v2_([^_]+)_[0-9a-f]{40}(?:\?expires=\d+)?$/.exec(tokenOrId.trim());
    const id = m === null ? tokenOrId : m[1];
    const answers = await this.#db.batch([
      this.#db.prepare("SELECT id FROM artifact_tokens WHERE id = ? AND repo_id = ?").bind(id, row.id),
      this.#db.prepare("DELETE FROM artifact_tokens WHERE id = ? AND repo_id = ?").bind(id, row.id),
    ]);
    const found = (answers[0] as D1Result).results[0];
    if (found === undefined) throw _artifactsError("not_found", `token ${JSON.stringify(id)} was not found`);
    return true;
  }
  async fork(name?: unknown, opts?: unknown): Promise<ArtifactsRepo> {
    const row = await this.#repo();
    const dest = _checkRepoName(name);
    const options = opts === undefined ? {} : opts;
    if (typeof options !== "object" || options === null) {
      throw _artifactsError("invalid_input", "invalid fork options");
    }
    const description = "description" in options && options.description !== undefined
      ? options.description
      : row.description;
    if (description !== null && typeof description !== "string") {
      throw _artifactsError("invalid_input", 'invalid fork options: "description" must be a string');
    }
    // Objects are content-addressed and shared: the fork copies the row and the ref
    // pointers in one transaction, never the bytes.
    const id = _artifactNewId();
    const at = _artifactNow();
    const refs = await this.#db.batch([
      this.#db.prepare("SELECT name, hash FROM artifact_refs WHERE repo_id = ?").bind(row.id),
      this.#db.prepare("SELECT status FROM artifact_repos WHERE name = ?").bind(dest),
    ]);
    // A duplicate destination is the common failure, and a failed INSERT across the
    // object stub logs an uncaught error on the object side even when caught here.
    // Check first like create does; the catch below stays for the lost race.
    if ((refs.at(-1) as D1Result).results[0] !== undefined) {
      throw _artifactsError("already_exists", `repository ${JSON.stringify(dest)} already exists`);
    }
    const pairs = ((refs[0] as D1Result).results as unknown as { name: string; hash: string }[]);
    const batch = [
      this.#db.prepare(
        "INSERT INTO artifact_repos(name, id, description, default_branch, created_at, updated_at, last_push_at, source, read_only, status) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 0, 'ready')",
      ).bind(dest, id, description, row.default_branch, at.iso, at.iso, `fork:${row.name}`),
      ...pairs.map((r) => this.#db.prepare("INSERT INTO artifact_refs(repo_id, name, hash) VALUES (?, ?, ?)").bind(id, r.name, r.hash)),
    ];
    try {
      await this.#db.batch(batch);
    } catch (e) {
      if (/unique|primary key|constraint/i.test((e as Error)?.message ?? "")) {
        throw _artifactsError("already_exists", `repository ${JSON.stringify(dest)} already exists`);
      }
      throw e;
    }
    return new ArtifactsRepo(_artifactsKey, this.#binding, this.#namespace, dest, this.#db, this.#stub);
  }
  async log(opts?: unknown): Promise<unknown[]> {
    const row = await this.#repo();
    const options = typeof opts === "object" && opts !== null ? opts : {};
    const ref = "ref" in options && typeof options.ref === "string" && options.ref !== "" ? options.ref : "HEAD";
    _checkRef(ref);
    const start = await this.#resolveRef(row, ref);
    if (start === null) throw _artifactsError("branch_not_found", `ref ${JSON.stringify(ref)} was not found`);
    const out: unknown[] = [];
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0 && out.length < 1000) {
      const sha = queue.shift() as string;
      const obj = await this.#object(sha);
      if (obj === null || obj.type !== "commit") continue;
      const heads = _artCommitHeads(obj.content);
      out.push({ hash: sha, tree: heads.tree, parents: heads.parents, message: heads.message });
      for (const parent of heads.parents) {
        if (!seen.has(parent)) { seen.add(parent); queue.push(parent); }
      }
    }
    return out;
  }
  async listRefs(opts?: unknown): Promise<unknown> {
    const row = await this.#repo();
    const options = (typeof opts === "object" && opts !== null ? opts : {}) as {
      prefix?: unknown; limit?: unknown; cursor?: unknown;
    };
    const prefix = typeof options.prefix === "string" ? options.prefix : undefined;
    if (prefix !== undefined) {
      if (!prefix.startsWith("refs/")) throw _artifactsError("invalid_input", "listRefs prefix must start with refs/");
      if (prefix.length > 256) throw _artifactsError("invalid_input", "listRefs prefix must be at most 256 UTF-8 bytes");
    }
    const rawLimit = options.limit;
    const limit = typeof rawLimit === "number" && Number.isInteger(rawLimit) ? rawLimit : _ARTIFACTS_REFS_MAX;
    if (limit < 1 || limit > _ARTIFACTS_REFS_MAX) {
      throw _artifactsError("invalid_input", `listRefs limit must be between 1 and ${_ARTIFACTS_REFS_MAX}`);
    }
    const at = _decodeRefsCursor(typeof options.cursor === "string" || options.cursor === undefined ? options.cursor : undefined, prefix ?? "");
    const answers = await this.#db.batch([
      this.#db.prepare("SELECT name, hash FROM artifact_refs WHERE repo_id = ? ORDER BY name").bind(row.id),
    ]);
    const rows = (answers.at(-1) as D1Result).results as unknown as { name: string; hash: string }[];
    const kept = prefix === undefined ? rows : rows.filter((r) => r.name.startsWith(prefix));
    const headTarget = `refs/heads/${row.default_branch}`;
    const headHash = kept.find((r) => r.name === headTarget)?.hash ?? null;
    const page = kept.slice(at, at + limit);
    const out: Record<string, unknown> = {
      head: { target: headTarget, hash: headHash },
      refs: page.map((r) => ({
        name: r.name,
        short_name: r.name.startsWith("refs/heads/")
          ? r.name.slice("refs/heads/".length)
          : r.name.startsWith("refs/tags/")
          ? r.name.slice("refs/tags/".length)
          : r.name,
        kind: r.name.startsWith("refs/heads/") ? "branch" : r.name.startsWith("refs/tags/") ? "tag" : "other",
        hash: r.hash,
        peeled_hash: null,
      })),
    };
    if (at + page.length < kept.length) out.cursor = _refsCursor(prefix ?? "", at + page.length);
    return out;
  }
  async readCommit(hash: unknown): Promise<unknown> {
    await this.#repo();
    const sha = _checkOid(hash);
    const obj = await this.#object(sha);
    if (obj === null || obj.type !== "commit") return null;
    const heads = _artCommitHeads(obj.content);
    return { hash: sha, tree: heads.tree, parents: heads.parents, message: heads.message };
  }
  async readTree(hashOrOpts?: unknown): Promise<unknown> {
    const row = await this.#repo();
    const options = typeof hashOrOpts === "object" && hashOrOpts !== null ? hashOrOpts : {};
    const rawRef = "ref" in options && typeof options.ref === "string" && options.ref !== "" ? options.ref : "HEAD";
    const rawPath = "path" in options && typeof options.path === "string" ? options.path.replace(/^\/+|\/+$/g, "") : "";
    const rawLimit = "limit" in options ? options.limit : undefined;
    const rawDepth = "maxDepth" in options ? options.maxDepth : undefined;
    const rawCursor = "cursor" in options ? options.cursor : undefined;
    const rawRecursive = "recursive" in options ? options.recursive : false;
    let sha: string;
    if (typeof hashOrOpts === "string") {
      sha = _checkOid(hashOrOpts);
    } else {
      _checkRef(rawRef);
      if (rawPath !== "") _checkRepoPath(rawPath);
      const resolved = await this.#resolveRef(row, rawRef);
      if (resolved === null) return null;
      const commit = await this.#object(resolved);
      if (commit === null || commit.type !== "commit") return null;
      sha = _artCommitHeads(commit.content).tree;
      if (rawPath !== "") {
        const stepped = await this.#stepPath(sha, rawPath);
        if (stepped === null) return null;
        sha = stepped;
      }
    }
    const limit = typeof rawLimit === "number" && Number.isInteger(rawLimit) ? rawLimit : _ARTIFACTS_TREE_MAX;
    if (limit < 1 || limit > _ARTIFACTS_TREE_MAX) {
      throw _artifactsError("invalid_input", `readTree limit must be between 1 and ${_ARTIFACTS_TREE_MAX}`);
    }
    const maxDepth = typeof rawDepth === "number" && Number.isInteger(rawDepth) ? rawDepth : _ARTIFACTS_TREE_DEPTH_MAX;
    if (maxDepth < 1 || maxDepth > _ARTIFACTS_TREE_DEPTH_MAX) {
      throw _artifactsError("invalid_input", `readTree maxDepth must be between 1 and ${_ARTIFACTS_TREE_DEPTH_MAX}`);
    }
    if (rawCursor !== undefined && typeof rawCursor !== "string") {
      throw _artifactsError("invalid_input", "invalid tree cursor");
    }
    const offset = typeof rawCursor === "string" ? _decodeListCursor(rawCursor) : 0;
    const entries = await this.#flattenTree(sha, "", rawRecursive === true, maxDepth);
    const page = entries.slice(offset, offset + limit);
    const out: Record<string, unknown> = { entries: page };
    if (offset + page.length < entries.length) out.cursor = _listCursor(offset + page.length);
    return out;
  }
  // The tree sha under `path` from `tree`: null when any step is missing or not a tree.
  async #stepPath(tree: string, path: string): Promise<string | null> {
    let current = tree;
    for (const part of path.split("/")) {
      const obj = await this.#object(current);
      if (obj === null || obj.type !== "tree") return null;
      const entry = _artTreeEntries(obj.content).find((e) => e.name === part && e.kind === "tree");
      if (!entry) return null;
      current = entry.hash;
    }
    return current;
  }
  // Entries under `tree`, flattened when recursive: `{mode,name,hash,kind,path}`.
  async #flattenTree(tree: string, base: string, recursive: boolean, maxDepth: number): Promise<Record<string, unknown>[]> {
    const obj = await this.#object(tree);
    if (obj === null || obj.type !== "tree") return [];
    const entries = _artTreeEntries(obj.content).map((e) => ({
      mode: e.mode,
      name: e.name,
      hash: e.hash,
      kind: e.kind,
      path: base === "" ? e.name : `${base}/${e.name}`,
    }));
    if (!recursive || maxDepth <= 1) return entries;
    const out: Record<string, unknown>[] = [];
    for (const entry of entries) {
      out.push(entry);
      if (entry.kind === "tree") out.push(...await this.#flattenTree(entry.hash as string, entry.path as string, true, maxDepth - 1));
    }
    return out;
  }
  async readBlob(hash: unknown): Promise<Blob | null> {
    await this.#repo();
    const sha = _checkOid(hash);
    const obj = await this.#object(sha);
    const bytes = obj !== null && obj.type === "blob" ? obj.content : await this.#legacyBlob(sha);
    if (bytes === null) return null;
    if (bytes.length > _ARTIFACTS_CONTENT_MAX) {
      throw _artifactsError("memory_limit", `blob is larger than ${_ARTIFACTS_CONTENT_MAX} bytes`);
    }
    return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "" });
  }
  async #legacyBlob(hash: string): Promise<Uint8Array | null> {
    const answers = await this.#db.batch([
      this.#db.prepare("SELECT size, bytes FROM artifact_blobs WHERE hash = ?").bind(hash),
    ]);
    const found = (answers.at(-1) as D1Result).results[0] as unknown as { size?: unknown; bytes?: unknown } | undefined;
    if (found === undefined) return null;
    if (typeof found.size !== "number" || found.size > _ARTIFACTS_CONTENT_MAX) {
      throw _artifactsError("memory_limit", `blob is larger than ${_ARTIFACTS_CONTENT_MAX} bytes`);
    }
    return _artBytes(found.bytes);
  }
  async readFile(args?: unknown): Promise<Blob | null> {
    const row = await this.#repo();
    const options = typeof args === "object" && args !== null ? args : {};
    const ref = "ref" in options && typeof options.ref === "string" ? options.ref : "";
    const path = "path" in options && typeof options.path === "string" ? options.path : "";
    if (ref === "" || path === "") {
      throw _artifactsError("invalid_input", "readFile requires non-empty ref and path");
    }
    _checkRef(ref);
    _checkRepoPath(path);
    const resolved = await this.#resolveRef(row, ref);
    if (resolved === null) return null;
    const commit = await this.#object(resolved);
    if (commit === null || commit.type !== "commit") return null;
    let tree = _artCommitHeads(commit.content).tree;
    const parts = path.replace(/^\/+|\/+$/g, "").split("/");
    for (let i = 0; i < parts.length; i++) {
      const obj = await this.#object(tree);
      if (obj === null || obj.type !== "tree") return null;
      const entry = _artTreeEntries(obj.content).find((e) => e.name === parts[i]);
      if (!entry) return null;
      if (i === parts.length - 1) {
        if (entry.kind !== "blob") return null;
        const blob = await this.#object(entry.hash);
        const bytes = blob !== null && blob.type === "blob" ? blob.content : await this.#legacyBlob(entry.hash);
        if (bytes === null) return null;
        return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "" });
      }
      if (entry.kind !== "tree") return null;
      tree = entry.hash;
    }
    return null;
  }
}
_bindingClass(Artifacts);
_bindingClass(ArtifactsRepo);
if (typeof Symbol.dispose === "symbol") {
  Object.defineProperty(ArtifactsRepo.prototype, Symbol.dispose, { configurable: true, value() {} });
}
if (typeof Symbol.asyncDispose === "symbol") {
  Object.defineProperty(ArtifactsRepo.prototype, Symbol.asyncDispose, { configurable: true, value() {} });
}

// Events the built-in objects send to the worker, by method: `(handlers, ctx, ...args) => result`.
type WorkerEventHandler = (target: WorkerHandlers | null | undefined, ctx: WorkerContext, ...args: unknown[]) => Promise<unknown>;
const _WORKER_EVENTS: Record<string, WorkerEventHandler> = {};
