// Freshness of a shared response. s-maxage wins regardless of the order of the directives.
const _cacheExpiry = (headers: Headers, status: number): number | null => {
  const directives = (headers.get("cache-control") ?? "").toLowerCase().split(",").map((d) => d.trim());
  let age: number | undefined, shared: number | undefined;
  for (const directive of directives) {
    if (/^private\s*=\s*(?:"set-cookie"|set-cookie)$/.test(directive)) headers.delete("set-cookie");
    else if (/^(private|no-store|no-cache)(?:\s*=|$)/.test(directive)) return null;
    const match = /^(s-maxage|max-age)\s*=\s*"?(\d+)"?$/.exec(directive);
    if (match?.[1] === "s-maxage") shared = Number(match[2]);
    else if (match) age = Number(match[2]);
  }
  if (headers.has("set-cookie")) return null;
  let seconds = shared ?? age;
  if (seconds === undefined) {
    const expires = headers.get("expires");
    if (expires !== null) return Date.parse(expires);
    if (status === 200 || status === 203 || status === 301) seconds = 7200;
    else if (status === 302 || status === 303) seconds = 1200;
    else if (status === 404 || status === 410) seconds = 180;
    else return null;
  }
  const elapsed = Math.max(0, Number(headers.get("age")) || 0);
  return Date.now() + 1000 * (Math.min(seconds, 2147483648) - elapsed);
};

const _notModified = (request: Headers, stored: Headers): boolean => {
  const tags = request.get("if-none-match");
  if (tags !== null) {
    const etag = stored.get("etag")?.replace(/^W\//, "");
    return tags.split(",").some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === etag);
  }
  return Date.parse(request.get("if-modified-since") ?? "") >= Date.parse(stored.get("last-modified") ?? "");
};

// What one cache keeps before its oldest entries make room, and the largest response it takes.
const _MAX_CACHE_BYTES = 1073741824;
const _MAX_CACHE_ENTRIES = 50000;
const _MAX_CACHED_RESPONSE = 536870912;
_SYSTEM.$Cache = class $Cache extends _BlobStore {
  // Of all entries. Counted once, then kept.
  declare _held: { bytes: number; entries: number };
  constructor(ctx: DurableObjectCtx, env: Env) {
    super(ctx, env);
    this._sql("CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY, url TEXT NOT NULL, path TEXT NOT NULL, variant TEXT NOT NULL, meta TEXT NOT NULL, size INTEGER NOT NULL, expires INTEGER NOT NULL)");
    this._sql("CREATE INDEX IF NOT EXISTS entries_url ON entries(url)");
    this._sql("CREATE INDEX IF NOT EXISTS entries_path ON entries(path)");
    this._sql("CREATE INDEX IF NOT EXISTS entries_expires ON entries(expires)");
    this._count();
  }

  _count(): void {
    const [{ bytes, entries }] = this._sql("SELECT coalesce(sum(size), 0) AS bytes, count(*) AS entries FROM entries");
    this._held = { bytes: Number(bytes), entries: Number(entries) };
  }

  _remove(which: string, ...params: unknown[]): SqlRow[] {
    const gone = this._sql("DELETE FROM entries WHERE " + which + " RETURNING id, size", ...params);
    this._held.entries -= gone.length;
    for (const { size } of gone) this._held.bytes -= Number(size);
    return gone;
  }
  _forget(which: string, ...params: unknown[]): void {
    for (const { id } of this._remove(which, ...params)) this._release({ id });
  }
  // The oldest go first, some at a time: to know which was read last would cost a write for each read.
  _oldest(): SqlRow[] {
    return this._remove("id IN (SELECT id FROM entries ORDER BY id LIMIT ?)", Math.max(1, this._held.entries - _MAX_CACHE_ENTRIES, this._held.entries >> 6));
  }

  async write(url: string, variant: CacheVariant, meta: CacheResponse, body: BlobBody): Promise<void> {
    const headers = new Headers(meta.headers);
    const expires = _cacheExpiry(headers, meta.status);
    if (expires === null || !(expires > Date.now())) {
      if (body instanceof ReadableStream) for await (const _ of body) { /* consume without storing */ }
      return;
    }
    try {
      await this._store(url, variant, { ...meta, headers: [...headers] }, expires, body);
    } catch (e) {
      if (!String(e).includes("SQLITE_FULL")) throw e;
      // No room, which is no reason for a cache to fail. Half of it goes, and at once: a full object
      // takes nothing but deletions, so even who still reads one of these is cut off.
      this._count();
      for (const goal = this._held.bytes / 2; this._held.bytes > goal;) {
        for (const { id } of this._oldest()) await this._erase(id);
      }
    }
    await this._schedule();
  }

  async _store(url: string, variant: CacheVariant, meta: CacheResponse, expires: number, body: BlobBody): Promise<void> {
    const blob = await this._write(body, _MAX_CACHED_RESPONSE);
    if (expires <= Date.now()) return;
    const headers = new Headers(meta.headers);
    headers.delete("cache-tag");
    headers.set("cf-cache-status", "HIT");
    headers.set("content-length", String(blob.size));
    meta.headers = [...headers];
    const fields = JSON.stringify(variant);
    this.ctx.storage.transactionSync(() => {
      this._forget("url = ? AND (variant = ? OR variant = '[]' OR ? = '[]')", url, fields, fields);
      this._sql("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?)", blob.id, url, url.split("?")[0], fields, JSON.stringify(meta), blob.size, expires);
      this._use(blob);
    });
    this._held.bytes += blob.size;
    this._held.entries++;
    while (this._held.bytes > _MAX_CACHE_BYTES || this._held.entries > _MAX_CACHE_ENTRIES) {
      for (const { id } of this._oldest()) this._release({ id });
    }
  }

  _matches(query: CacheQuery): SqlRow[] {
    const by = query.ignoreSearch ? "path" : "url";
    const key = query.ignoreSearch ? query.url.split("?")[0] : query.url;
    const rows = this._sql("SELECT id, variant FROM entries WHERE " + by + " = ? AND expires > ? ORDER BY id", key, Date.now());
    if (query.ignoreVary) return rows;
    const headers = new Headers(query.headers);
    return rows.filter(({ variant }) => {
      const fields: CacheVariant = JSON.parse(String(variant));
      return fields.every(([name, value]) => headers.get(name) === value);
    });
  }

  async read(query: CacheQuery): Promise<{ result: CacheResponse; body?: ReadableStream } | null> {
    const [entry] = this._matches(query);
    if (!entry) return null;
    const [{ size, meta }] = this._sql("SELECT size, meta FROM entries WHERE id = ?", entry.id);
    const result: CacheResponse = JSON.parse(String(meta));
    const request = new Headers(query.headers);
    const headers = new Headers(result.headers);
    let offset = 0, length = Number(size);
    const range = _byteRange(request.get("range") ?? "", length);
    if (_notModified(request, headers)) {
      result.status = 304;
      result.statusText = "Not Modified";
      headers.delete("content-length");
    } else if (range && result.status === 200) {
      if (range === "unsatisfiable") {
        result.status = 416;
        result.statusText = "Range Not Satisfiable";
        headers.set("content-range", `bytes */${size}`);
        headers.delete("content-length");
      } else {
        const [start, end] = range;
        offset = start;
        length = end - start + 1;
        result.status = 206;
        result.statusText = "Partial Content";
        headers.set("content-range", `bytes ${start}-${end}/${size}`);
        headers.set("content-length", String(length));
      }
    }
    result.headers = [...headers];
    if (query.head || result.status === 416 || _NULL_BODY.includes(result.status)) return { result };
    return { result, body: this._read([{ id: entry.id, size: Number(size) }], offset, length) };
  }

  async remove(query: CacheQuery): Promise<{ result: boolean }> {
    const entries = this._matches(query);
    for (const { id } of entries) this._forget("id = ?", id);
    if (entries.length) await this._schedule();
    return { result: entries.length > 0 };
  }
  _nextExpiry(): number | null {
    const [{ expires }] = this._sql("SELECT MIN(expires) AS expires FROM entries");
    return expires === null ? null : Number(expires);
  }
  _expire(): void {
    this._forget("expires <= ?", Date.now());
  }
};
