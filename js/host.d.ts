// The host functions that `pkg/cell/vm.blood` registers for BLADE itself, beside those of Bless's runtime
// (`node_modules/bless/js/host.d.ts`). It holds types only, and is never part of a program.

/// The cursor `__blade_sql` answers with: column names, rows of cells, how
/// many rows it wrote, whether the database changed, and how many statements ran.
interface SqlCursorData {
  c: string[];
  r: unknown[][];
  w: number;
  d: boolean;
  n: number;
  cursor?: number;
  read?: number;
}
/// Runs `query` with `params` in the running object's database, or answers its
/// size in bytes when `params` is null.
declare function __blade_sql(query: string, params: unknown[], cursor?: number): SqlCursorData;
declare function __blade_sql(query: "", params: null): number;
/// Read or advance the storage sequence in the current transaction.
declare function __blade_sql(query: "sequence", advance: boolean): number;
/// Base64 of a standalone SQLite image without object metadata.
declare function __blade_sql(query: "dump", params: null): string;
declare function __blade_sql(cursor: number, advance: boolean): unknown[] | null;
declare function __blade_sql(cursor: number, advance: "rest"): (unknown[] | null)[];
/// Each facet is a private database stored in the root object's transaction.
declare function __blade_facet(path: string, op: "delete" | "revoke"): null;
declare function __blade_facet(path: string, op: "grant", token: string): null;
declare function __blade_facet(path: string, op: "clone", target: string): null;
declare function __blade_facet(path: string, op: "alarm", action: "set", time: number, startup: string): null;
declare function __blade_facet(path: string, op: "alarm", action: "get"): number | null;
declare function __blade_facet(path: string, op: "alarm", action: "delete"): null;
declare function __blade_facet(path: string, op: "sql", query: string, params: unknown[]): SqlCursorData;
declare function __blade_facet(path: string, op: "sql", query: "", params: null): number;
declare function __blade_facet(path: string, op: "sql", query: "sequence", advance: boolean): number;
declare function __blade_facet(path: string, op: "kv", action: "get", key: string): string | null;
declare function __blade_facet(path: string, op: "kv", action: "put", key: string, value: string): null;
declare function __blade_facet(path: string, op: "kv", action: "delete", key: string): boolean;
declare function __blade_facet(path: string, op: "kv", action: "deleteAll"): null;
declare function __blade_facet(path: string, op: "kv", action: "list", prefix: unknown, start: unknown, after: unknown, end: unknown, limit: unknown, reverse: boolean): [string, string][];
declare function __blade_facet(path: string, op: "savepoint", action: "begin" | "release" | "rollback"): null;
/// The running object's key-value storage: `get` answers the encoded value
/// or null, `list` answers `[key, encoded][]`, the rest answer whether they
/// changed anything.
declare function __blade_kv(op: "get", key: string): string | null;
declare function __blade_kv(op: "put", key: string, value: string): boolean;
declare function __blade_kv(op: "delete", key: string): boolean;
declare function __blade_kv(
  op: "list",
  prefix: unknown,
  start: unknown,
  startAfter: unknown,
  end: unknown,
  limit: unknown,
  reverse: boolean,
): [string, string][];
declare function __blade_kv(op: "deleteAll"): null;
declare function __blade_bookmark(op: "current"): string;
declare function __blade_bookmark(op: "time", ms: number): string;
declare function __blade_bookmark(op: "restore", bookmark: string): string;
/// The running object's alarm: what `setAlarm` wrote, or null. Values pass
/// through to the host, which refuses what is not a time or null.
declare function __blade_alarm(op: "set", at: unknown): null;
declare function __blade_alarm(op: "get"): number | null;
declare function __blade_alarm(op: "delete"): null;
/// Runs `run` with storage writes held back until it returns.
declare function __blade_savepoint(op: "begin" | "release" | "rollback"): null;
/// The id `idFromName` gives for `name` under class `cls`.
declare function __blade_id(cls: string, name: string): string;
/// Mints an OIDC token for the running Worker's declared binding: answers
/// `{token}` or `{error}` as a value, which the guest binding returns or throws.
declare function __blade_oidc(
  op: "getToken",
  binding: string,
  audience: string,
  alg: string,
  worker: string,
  version: string,
): { token?: unknown; error?: unknown };
/// Metadata, then at most 64 KiB of the same file, in base64.
interface AssetFile { is_dir: false; tag: string; size: number }
declare function __blade_asset(path: string): AssetFile | { is_dir: true } | null;
declare function __blade_asset(path: string, offset: number, length: number, tag: string): string | null;
/// Sends one frame on the cell's link: the payload, then the head as JSON.
declare function __blade_send(body: Uint8Array | string | null, head: object): void;
/// Save a snapshot, read the next piece as base64, or release it.
declare function __blade_upload(body: Uint8Array, id: number): boolean;
declare function __blade_upload(body: null, id: number, offset: number): string;
declare function __blade_upload(body: null, id: number): void;

/// One pull from pkg/rewriter returns the consumed byte count and ordered token events.
/// A string answer from any operation is a parser error.
type HTMLAttribute = [name: string, value: string, raw: string, spelling: string];
type HTMLEvent =
  | ["open", string, number, boolean, number[], string, HTMLAttribute[], boolean, string]
  | ["close", string, number, string]
  | ["text", string, boolean]
  | ["comment", string, string]
  | ["doctype", string, string | null, string | null, string | null]
  | ["raw", string];
declare function __blade_html(data: null, op: "check" | "open", selectors: (string | null)[]): number | null | string;
declare function __blade_html(data: Uint8Array | null, op: "push" | "finish", id: number): [number, HTMLEvent[]] | string;
declare function __blade_html(data: null, op: "close", id: number): null | string;

/// Ambient type declarations for `cloudflare:sockets`, implemented in `js/sockets.ts`.
declare module "cloudflare:sockets" {
  export interface SocketAddress {
    hostname: string;
    port: number;
  }
  export interface SocketOptions {
    secureTransport?: "off" | "on" | "starttls";
    allowHalfOpen?: boolean;
    highWaterMark?: number | bigint;
  }
  export interface TlsOptions {
    expectedServerHostname?: string;
  }
  export interface SocketInfo {
    remoteAddress?: string;
    localAddress?: string;
  }
  export interface Socket {
    readonly readable: ReadableStream;
    readonly writable: WritableStream;
    readonly opened: Promise<SocketInfo>;
    readonly closed: Promise<void>;
    readonly upgraded: boolean;
    readonly secureTransport: "off" | "on" | "starttls";
    readonly protocol: "tcp";
    close(): Promise<void>;
    startTls(options?: TlsOptions): Socket;
  }
  export function connect(address: string | SocketAddress, options?: SocketOptions): Socket;
}

declare module "cloudflare:email" {
  export class EmailMessage {
    constructor(from: string, to: string, raw: string | ReadableStream<Uint8Array>);
  }
}

/// Only the factory of node:internal/fs receives this argument, from js/main.ts.
declare const __fsHost: FsHost;

// Other native members provided by the pinned Bless runtime.
interface TextEncoder {
  readonly encoding: string;
  encode(input?: string): Uint8Array<ArrayBuffer>;
}
interface FormData {
  entries(): IterableIterator<[string, string | File]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string | File>;
  forEach<This = unknown>(callback: (this: This, value: string | File, key: string, parent: FormData) => void, thisArg?: This): void;
  [Symbol.iterator](): IterableIterator<[string, string | File]>;
}
interface SubtleCrypto {
  // ck_export_jwk writes kty for every algorithm.
  exportKey(format: string, key: CryptoKey): Promise<ArrayBuffer | (JsonWebKey & { kty: string })>;
}
