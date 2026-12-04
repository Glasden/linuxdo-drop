import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

interface StatementColumnLike {
  name: string;
}

interface ExtendedStatementSync {
  all(...anonymousParameters: SQLInputValue[]): unknown[];
  get(...anonymousParameters: SQLInputValue[]): unknown;
  run(...anonymousParameters: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  columns?: () => StatementColumnLike[];
  setReturnArrays?: (enabled: boolean) => void;
}

interface SerializableDatabaseSync {
  serialize?: () => Uint8Array;
}

function normalizeBindValue(value: unknown, index: number): SQLInputValue {
  if (value === null) return null;
  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      throw new TypeError(`D1_TYPE_ERROR: NaN is not supported for bound parameter ${index + 1}`);
    }
    return value;
  }
  if (typeof value === "string" || typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value === undefined) {
    throw new TypeError(`D1_TYPE_ERROR: Type 'undefined' not supported for value at index ${index + 1}`);
  }
  throw new TypeError(`D1_TYPE_ERROR: Unsupported parameter type '${typeof value}' at index ${index + 1}`);
}

function toPlainRow(row: unknown): Record<string, unknown> {
  if (typeof row === "object" && row !== null) {
    return Object.assign({}, row as Record<string, unknown>);
  }
  return {};
}

export function openSqliteDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:" && !dbPath.startsWith("file::memory:")) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:" && !dbPath.startsWith("file::memory:")) {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

class SqliteD1PreparedStatement implements D1PreparedStatement {
  readonly #adapter: SqliteD1Database;
  readonly #sql: string;
  readonly #params: SQLInputValue[];

  constructor(adapter: SqliteD1Database, sql: string, params: SQLInputValue[]) {
    this.#adapter = adapter;
    this.#sql = sql;
    this.#params = params;
  }

  _owner(): SqliteD1Database {
    return this.#adapter;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    const normalized = values.map((v, i) => normalizeBindValue(v, i));
    return new SqliteD1PreparedStatement(this.#adapter, this.#sql, normalized);
  }

  _executeSync<T = Record<string, unknown>>(): D1Result<T> {
    const start = performance.now();
    const stmt = this.#adapter.rawDb.prepare(this.#sql) as unknown as ExtendedStatementSync;
    const hasColumns = typeof stmt.columns === "function" ? stmt.columns().length > 0 : null;

    let results: T[];
    let changes = 0;
    let lastRowId = 0;

    if (hasColumns === false) {
      const info = stmt.run(...this.#params);
      changes = Number(info.changes);
      lastRowId = Number(info.lastInsertRowid);
      results = [];
    } else {
      const beforeTotal = this.#adapter._totalChanges();
      const rawRows = stmt.all(...this.#params);
      const afterTotal = this.#adapter._totalChanges();
      if (afterTotal > beforeTotal) {
        changes = this.#adapter._changes();
        lastRowId = this.#adapter._lastInsertRowid();
      }
      results = rawRows.map((row) => toPlainRow(row) as T);
    }

    const duration = performance.now() - start;
    return {
      success: true,
      results,
      meta: {
        duration,
        size_after: 0,
        rows_read: results.length,
        rows_written: changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        changes,
        served_by_region: "local",
        served_by_primary: true,
      },
    };
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const { results } = this._executeSync<Record<string, unknown>>();
    if (results.length === 0) return null;
    const row = results[0];
    if (colName === undefined) return row as T;
    if (!Object.prototype.hasOwnProperty.call(row, colName)) {
      throw new Error(`D1_COLUMN_NOTFOUND: Column not found: ${colName}`);
    }
    const value = row[colName];
    return (value === undefined ? null : value) as T | null;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this._executeSync<T>();
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this._executeSync<T>();
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const stmt = this.#adapter.rawDb.prepare(this.#sql) as unknown as ExtendedStatementSync;
    const cols = typeof stmt.columns === "function" ? stmt.columns().map((c) => c.name) : null;

    if (typeof stmt.setReturnArrays === "function") {
      stmt.setReturnArrays(true);
      const rows = stmt.all(...this.#params) as T[];
      if (options?.columnNames) {
        return [cols ?? [], ...rows];
      }
      return rows;
    }

    const rawRows = stmt.all(...this.#params).map(toPlainRow);
    const derivedCols = cols ?? (rawRows.length > 0 ? Object.keys(rawRows[0]) : []);
    const rows = rawRows.map((row) => derivedCols.map((col) => row[col]) as T);
    if (options?.columnNames) {
      return [derivedCols, ...rows];
    }
    return rows;
  }
}

export class SqliteD1Database implements D1Database {
  readonly rawDb: DatabaseSync;
  readonly #totalChangesStmt;
  readonly #changesStmt;
  readonly #lastInsertRowidStmt;
  #closed = false;

  constructor(rawDb: DatabaseSync) {
    this.rawDb = rawDb;
    this.#totalChangesStmt = rawDb.prepare("SELECT total_changes() AS n");
    this.#changesStmt = rawDb.prepare("SELECT changes() AS n");
    this.#lastInsertRowidStmt = rawDb.prepare("SELECT last_insert_rowid() AS n");
  }

  static open(dbPath: string): SqliteD1Database {
    return new SqliteD1Database(openSqliteDatabase(dbPath));
  }

  _totalChanges(): number {
    const row = this.#totalChangesStmt.get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  _changes(): number {
    const row = this.#changesStmt.get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  _lastInsertRowid(): number {
    const row = this.#lastInsertRowidStmt.get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this, query, []);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    if (statements.length === 0) return [];
    const prepared: SqliteD1PreparedStatement[] = [];
    for (const stmt of statements) {
      if (!(stmt instanceof SqliteD1PreparedStatement) || stmt._owner() !== this) {
        throw new TypeError("D1_ERROR: Statement does not belong to this database instance");
      }
      prepared.push(stmt);
    }

    this.rawDb.exec("BEGIN IMMEDIATE");
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of prepared) {
        results.push(stmt._executeSync<T>());
      }
      this.rawDb.exec("COMMIT");
      return results;
    } catch (error) {
      try {
        this.rawDb.exec("ROLLBACK");
      } catch {
        // SQLite may have already rolled back automatically on certain constraint modes.
      }
      throw error;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    const start = performance.now();
    this.rawDb.exec(query);
    return {
      count: 1,
      duration: performance.now() - start,
    };
  }

  withSession(_constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint): D1DatabaseSession {
    return {
      prepare: (query: string) => this.prepare(query),
      batch: <T = unknown>(statements: D1PreparedStatement[]) => this.batch<T>(statements),
      getBookmark: () => "local",
    };
  }

  async dump(): Promise<ArrayBuffer> {
    const ext = this.rawDb as unknown as SerializableDatabaseSync;
    if (typeof ext.serialize === "function") {
      const bytes = ext.serialize();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    }
    throw new Error("D1 dump() is not supported on this Node.js runtime");
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.rawDb.close();
  }
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export function runMigrations(
  target: DatabaseSync | SqliteD1Database,
  migrationsDir: string,
): MigrationResult {
  const rawDb = target instanceof SqliteD1Database ? target.rawDb : target;
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  const appliedRows = rawDb.prepare("SELECT name FROM _migrations").all() as Array<{ name: string }>;
  const alreadyApplied = new Set(appliedRows.map((row) => String(row.name)));

  const files = readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith(".sql"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const applied: string[] = [];
  const skipped: string[] = [];
  const recordStmt = rawDb.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)");

  for (const file of files) {
    if (alreadyApplied.has(file)) {
      skipped.push(file);
      continue;
    }
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    rawDb.exec("BEGIN IMMEDIATE");
    try {
      rawDb.exec(sql);
      recordStmt.run(file, Date.now());
      rawDb.exec("COMMIT");
      applied.push(file);
    } catch (error) {
      try {
        rawDb.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction is already closed.
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to apply migration ${file}: ${message}`, { cause: error });
    }
  }

  return { applied, skipped };
}
