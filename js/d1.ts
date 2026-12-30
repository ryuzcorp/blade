// D1, kept by js/system/d1.js.

const _d1Error = (prefix: string, message: string): Error => new Error(`${prefix}: ${message}`, { cause: new Error(message) });

const _d1Param = (v: unknown): SqlParam => {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return _sqlParamD1(v);
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return _sqlParamD1(v);
  if (Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255)) {
    return { b: new Uint8Array(v).toBase64() };
  }
  throw _d1Error("D1_TYPE_ERROR", `Type '${typeof v}' not supported for value '${String(v)}'`);
};
// Bytes come back as an array of numbers, as from Cloudflare.
const _d1Cell = (v: unknown): unknown => v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v;

const _d1ExecLines = (sql: string): { text: string; count: number; firstLine: string } => {
  const trimmed = sql.trim();
  const lines = trimmed.split(/\r?\n/);
  const firstLine = lines[0] ?? "";
  let count = 0;
  let inBlock = false;
  for (const raw of lines) {
    let line = raw.trim();
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end < 0) continue;
      line = line.slice(end + 2).trim();
      inBlock = false;
    }
    while (line.startsWith("/*")) {
      const end = line.indexOf("*/");
      if (end < 0) { inBlock = true; line = ""; break; }
      line = line.slice(end + 2).trim();
    }
    const stripped = line.replace(/--.*$/, "").replaceAll(";", "").trim();
    if (stripped.length > 0) count++;
  }
  return { text: trimmed, count, firstLine };
};

/// What a D1 query answers: the columns, the rows of cells, and the metadata.
interface D1Result {
  success: boolean;
  meta: unknown;
  results: Record<string, unknown>[];
}
interface D1RawAnswer {
  columns: string[];
  rows: unknown[][];
  meta: unknown;
}
interface D1Answer {
  columns: string[];
  rows: unknown[][];
  _result: () => D1Result;
}
type D1Query = (statements: D1PreparedStatement[], session?: D1SessionState) => Promise<D1Answer[]>;

class D1PreparedStatement {
  #query: D1Query;
  declare statement: string;
  declare params: unknown[];
  constructor(query: D1Query, sql: unknown, params: unknown[]) {
    this.#query = query;
    this.statement = String(sql);
    this.params = params;
  }
  bind(...params: unknown[]): D1PreparedStatement { return new D1PreparedStatement(this.#query, this.statement, params.map(_d1Param)); }
  async all(): Promise<D1Result> { return (await this.#query([this]))[0]._result(); }
  run(): Promise<D1Result> { return this.all(); }
  async first(column?: unknown): Promise<unknown> {
    const [row] = (await this.all()).results;
    if (row === undefined) return null;
    if (column === undefined) return row;
    if (!Object.hasOwn(row, column as string)) {
      throw new Error("D1_COLUMN_NOTFOUND: Column not found (" + (column as string) + ")", { cause: new Error("Column not found") });
    }
    return row[column as string];
  }
  async raw(options?: { columnNames?: unknown }): Promise<unknown> {
    const { columnNames = false } = options ?? {};
    const [{ columns, rows }] = await this.#query([this]);
    return columnNames ? [columns, ...rows] : rows;
  }
}

interface D1SessionState {
  query: D1Query;
  bookmark: string | null;
}

const _d1InitialBookmark = (constraint: unknown): string | null => {
  if (constraint == null) return null;
  if (typeof constraint !== "string") throw new TypeError("constraintOrBookmark?.trim is not a function");
  const value = constraint.trim();
  if (!value || value === "first-primary" || value === "first-unconstrained") return null;
  return value;
};

const _d1Sessions = new WeakMap<D1DatabaseSession, D1SessionState>();
class D1DatabaseSession {
  constructor(baseQuery: D1Query, constraint?: unknown) {
    const state: D1SessionState = {
      bookmark: _d1InitialBookmark(constraint),
      query: (statements) => baseQuery(statements, state),
    };
    _d1Sessions.set(this, state);
  }
  prepare(sql: unknown): D1PreparedStatement {
    const s = _d1Sessions.get(this);
    if (s === undefined) throw new TypeError("Invalid D1DatabaseSession");
    return new D1PreparedStatement(s.query, sql, []);
  }
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    const s = _d1Sessions.get(this);
    if (s === undefined) throw new TypeError("Invalid D1DatabaseSession");
    return (await s.query(statements)).map((answer) => answer._result());
  }
  getBookmark(): string | null {
    const s = _d1Sessions.get(this);
    if (s === undefined) throw new TypeError("Invalid D1DatabaseSession");
    return s.bookmark;
  }
}

class D1Database extends WrappedBinding {
  #stub: ReturnType<typeof _systemStub>;
  constructor(stub: ReturnType<typeof _systemStub>) {
    super();
    this.#stub = stub;
  }
  async #reported(call: Promise<unknown>, prefix: string = "D1_ERROR", line?: string): Promise<unknown> {
    try { return await call; } catch (e) {
      let msg = String((e as { message?: unknown }).message ?? e);
      if (msg === "SQL code did not contain a statement.") msg = "No SQL statements detected.";
      else if (msg === "Wrong number of parameter bindings for SQL query") msg = "Wrong number of parameter bindings for SQL query.";
      if (line !== undefined) return Promise.reject(_d1Error("D1_EXEC_ERROR", `Error in line 1: ${line}: ${msg}`));
      throw _d1Error(prefix, msg);
    }
  }
  #query: D1Query = async (statements, session) => {
    if (statements.length === 0) throw _d1Error("D1_ERROR", "No SQL statements detected.");
    const { answers, bookmark } = await this.#reported(this.#stub.query(
      statements.map(({ statement, params }) => [statement, params]), session?.bookmark ?? null,
    )) as { answers: D1RawAnswer[]; bookmark: string };
    // Two requests can finish out of order. Never move a session backwards.
    if (session && (session.bookmark === null || bookmark > session.bookmark)) session.bookmark = bookmark;
    return answers.map(({ columns, rows, meta }) => ({
      columns,
      rows: rows.map((row) => (row as unknown[]).map(_d1Cell)),
      _result() {
        return { success: true, meta, results: this.rows.map((row) => Object.fromEntries(row.map((v, i) => [columns[i], v]))) };
      },
    }));
  };
  prepare(sql: unknown): D1PreparedStatement { return new D1PreparedStatement(this.#query, sql, []); }
  query(sql: unknown): Promise<D1Result> { return this.prepare(sql).all(); }
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    return (await this.#query(statements)).map((answer) => answer._result());
  }
  async dump(): Promise<ArrayBuffer> {
    const image = await this.#reported(this.#stub.dump(), "D1_DUMP_ERROR");
    if (!(image instanceof ArrayBuffer)) throw _d1Error("D1_DUMP_ERROR", "Invalid database image");
    return image;
  }
  async exec(sql: unknown): Promise<unknown> {
    const { text, count, firstLine } = _d1ExecLines(String(sql));
    if (count === 0) throw _d1Error("D1_EXEC_ERROR", `Error in line 1: ${firstLine}: No SQL statements detected.`);
    const result = await this.#reported(this.#stub.script(text), "D1_EXEC_ERROR", firstLine) as { duration: number };
    return { count, duration: result.duration };
  }
  // Both initial constraints can read from the one primary.
  withSession(constraint?: unknown): D1DatabaseSession { return new D1DatabaseSession(this.#query, constraint); }
}
_BINDINGS.d1 = ({ database_id }: { database_id: string }) => new D1Database(_systemStub("$D1", database_id, ["query", "script", "dump"]));
