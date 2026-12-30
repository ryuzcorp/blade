// The object behind a D1 database, which is the object's own.

_SYSTEM.$D1 = class $D1 extends DurableObject {
  declare _wrote: boolean;
  constructor(ctx: DurableObjectCtx, env: Env) {
    super(ctx, env);
    this._wrote = false;
  }
  // The sequence lives in the same SQLite transaction as the user tables.
  // A failed statement, batch or commit therefore cannot advance the bookmark.
  _sequence(changed: boolean): string {
    const sequence = __blade_sql("sequence", changed);
    if (!Number.isSafeInteger(sequence)) throw new Error("Invalid D1 sequence");
    const bookmark = "00000001-" + sequence.toString(16).padStart(16, "0");
    return bookmark;
  }

  async query(statements: [unknown, unknown[]][]): Promise<unknown> {
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      // Bookmarks are opaque routing hints. Local queries always use the
      // primary, so there is no replica to catch up before reading.
      const current = this._sequence(false);
      const answers = statements.map(([text, params]) => {
        const start = performance.now();
        const cursor = sql.exec(text, ...params.map((v) => v !== null && typeof v === "object" ? Uint8Array.fromBase64((v as { b: string }).b) : v));
        const info = _cursorState(cursor);
        const written = cursor.rowsWritten;
        if (written > 0) this._wrote = true;
        const rows = [...cursor.raw()];
        const duration = performance.now() - start;
        const meta = {
          duration, timings: { sql_duration_ms: duration }, changes: written, changed_db: info.changed,
          rows_read: rows.length, rows_written: written, total_attempts: 1,
          size_after: Math.max(4096, sql.databaseSize - 8192),
          last_row_id: this._wrote ? sql.exec("SELECT last_insert_rowid() AS id").one().id : 0,
        };
        return { columns: cursor.columnNames, rows, meta };
      });
      const changed = answers.some((answer) => answer.meta.changed_db);
      return { answers, bookmark: changed ? this._sequence(true) : current };
    });
  }

  async script(text: unknown): Promise<unknown> {
    const start = performance.now();
    return this.ctx.storage.transactionSync(() => {
      const cursor = this.ctx.storage.sql.exec(text);
      if (cursor.rowsWritten > 0) this._wrote = true;
      const info = _cursorState(cursor);
      if (info.changed) this._sequence(true);
      return { count: info.statements, duration: performance.now() - start };
    });
  }

  async dump(): Promise<ArrayBuffer> {
    const image = Uint8Array.fromBase64(__blade_sql("dump", null)).buffer;
    if (!(image instanceof ArrayBuffer)) throw new Error("Invalid database image");
    return image;
  }

  // One migration, applied and recorded in a single transaction, so a failure
  // rolls back whole and a re-run starts clean.
  async migrate(table: string, name: string, sqlText: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(sqlText);
      this._wrote = true;
      this.ctx.storage.sql.exec(`INSERT INTO "${table}" (name) VALUES (?)`, name);
    });
  }

  // The operator data plane: POST http://admin/d1/<action> with a JSON body, behind
  // front's bearer token. Only front writes these URLs, and this object is the database
  // the path named, so no identity travels in the body. Answers stream nothing: batches
  // run as one transaction, and only the export leaves as text.
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // The Artifacts namespace object doubles as the git and host server: front routes
    // `http://artifacts/...` here, and the serving module owns the auth, the policy
    // and the store. Anything else keeps the admin-only shape from before.
    if (url.host === "artifacts") {
      try {
        return await _artifactsFetch(this.ctx, request);
      } catch (e) {
        if (e instanceof _GitProtoError) return new Response(e.message + "\n", { status: e.status });
        return Response.json({ code: "INTERNAL_ERROR", message: String(e instanceof Error ? e.message : e), numericCode: 10400 }, { status: 500 });
      }
    }
    // DurableObject defines no fetch: without an admin URL there is no handler, as before.
    if (url.host !== "admin" || !url.pathname.startsWith("/d1/")) return new Response(null, { status: 404 });
    try {
      return await this._admin(url.pathname.slice("/d1/".length), request);
    } catch (e) {
      return _adminFail(e);
    }
  }

  // The webhook sweep: redeliver whatever the delivery cursor has not covered. Only
  // Artifacts namespaces keep the event tables; every other database skips the work.
  async alarm(): Promise<void> {
    await _artifactsAlarm(this.ctx);
  }

  async _admin(op: string, request: Request): Promise<Response> {
    const input = await _adminBody(request, 32 << 20);
    _adminScope(input, "database", this.ctx);
    const sql = this.ctx.storage.sql;
    if (op === "query") {
      const statement = _adminString(input, "sql");
      const params = input.params === undefined ? [] : input.params;
      if (!Array.isArray(params)) throw new Error('"params" must be an array');
      return Response.json(await this.query([[statement, params]]));
    }
    if (op === "execute") {
      return Response.json(await this.script(_adminString(input, "sql")));
    }
    if (op === "batch") {
      if (!Array.isArray(input.statements)) throw new Error('"statements" must be an array of {"sql", "params"}');
      const statements = input.statements.map((item, index): [unknown, unknown[]] => {
        if (!item || typeof item !== "object" || !("sql" in item) || typeof item.sql !== "string") {
          throw new Error(`batch statement ${index} needs a "sql" string`);
        }
        const params = "params" in item ? item.params : [];
        if (!Array.isArray(params)) throw new Error(`batch statement ${index} needs "params" to be an array`);
        return [item.sql, params];
      });
      return Response.json(await this.query(statements));
    }
    if (op === "schema") {
      return Response.json(await this.query([["SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid", []]]));
    }
    if (op === "export") {
      return new Response(this._adminExport(), { headers: { "content-type": "application/sql" } });
    }
    if (op === "size") {
      return Response.json({ bytes: sql.databaseSize });
    }
    if (op === "migrations/pending" || op === "migrations/apply") {
      const table = _adminTable(input.table);
      this.ctx.storage.transactionSync(() => {
        sql.exec(`CREATE TABLE IF NOT EXISTS "${table}" (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      });
      const applied = new Set(sql.exec(`SELECT name FROM "${table}"`).toArray().map((row) => String(row.name)));
      if (!Array.isArray(input.migrations)) throw new Error('"migrations" must be an array of {"name", "sql"}');
      const wanted = input.migrations.map((item, index): { name: string; sql: string } => {
        if (!item || typeof item !== "object" || !("name" in item) || typeof item.name !== "string" || !("sql" in item) || typeof item.sql !== "string") {
          throw new Error(`migration ${index} needs a "name" and a "sql" string`);
        }
        return { name: item.name, sql: item.sql };
      });
      const pending = wanted.filter(({ name }) => !applied.has(name));
      if (op === "migrations/pending") return Response.json({ table, pending: pending.map(({ name }) => name) });
      const done: string[] = [];
      for (const { name, sql: text } of pending) {
        await this.migrate(table, name, text);
        done.push(name);
      }
      return Response.json({ table, applied: done });
    }
    return _adminFail(404, "not_found");
  }

  // The live database as SQL: schema beside data in creation order, one snapshot.
  _adminExport(): string {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const parts: string[] = [];
      const objects = sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid").toArray();
      for (const row of objects) {
        if (typeof row.sql !== "string" || row.sql === "" || (typeof row.name === "string" && row.name.startsWith("_blade_"))) continue;
        parts.push(row.sql + ";");
      }
      for (const row of objects) {
        if (row.type !== "table" || typeof row.name !== "string" || row.name.startsWith("sqlite_") || row.name.startsWith("_blade_")) continue;
        const quoted = '"' + row.name.replace(/"/g, '""') + '"';
        for (const record of sql.exec(`SELECT * FROM ${quoted}`).toArray()) {
          parts.push(`INSERT INTO ${quoted} VALUES (${Object.values(record).map(_adminD1Value).join(", ")});`);
        }
      }
      return parts.join("\n");
    });
  }
};

// The operator data plane's shared request plumbing. Front gates the token and the method;
// these only shape the JSON the object answers. System files share one scope, so every
// name here carries the _admin prefix.
const _adminFail = (e: unknown, message?: string): Response => {
  if (typeof message === "string") return Response.json({ error: message }, { status: 404 });
  let status = 400;
  if (e && typeof e === "object" && "status" in e && typeof e.status === "number") status = e.status;
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status });
};

// The JSON body of a data-plane call, bounded before it is parsed.
const _adminBody = async (request: Request, maxBytes: number): Promise<Record<string, unknown>> => {
  const text = await request.text();
  if (text.length > maxBytes) throw new Error("the body is larger than the data-plane limit");
  let json: unknown = {};
  if (text.trim() !== "") json = JSON.parse(text);
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("the body must be a JSON object");
  return json as Record<string, unknown>;
};

const _adminString = (input: Record<string, unknown>, name: string): string => {
  if (typeof input[name] !== "string") throw new Error(`"${name}" must be a string`);
  return input[name] as string;
};

// The scope the caller's path named must be this object. Front routed by it; a body that
// names another is a mistake, not a redirect.
const _adminScope = (input: Record<string, unknown>, name: string, ctx: DurableObjectCtx): void => {
  if (input[name] === undefined) return;
  const own = typeof ctx.id === "string" ? ctx.id : ctx.id.name as string;
  if (input[name] !== own) throw new Error(`"${name}" names another store`);
};

// A migrations ledger is a plain identifier: it reaches the SQL as one.
const _adminTable = (table: unknown): string => {
  const name = table === undefined ? "d1_migrations" : table;
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error("the migrations table must be a plain identifier");
  }
  return name;
};

const _adminD1Value = (value: unknown): string => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "string") return "'" + value.replace(/'/g, "''") + "'";
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value instanceof Uint8Array ? value : null;
  if (bytes !== null) return "X'" + bytes.toHex() + "'";
  throw new Error("cannot export a value of type " + typeof value);
};
