import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { LocalIndex } from "../../index/local-index.ts";

// ---------------------------------------------------------------------------
// Helper: build a minimal fake Database object for catch/defensive branches.
// Only the methods that verify.ts actually calls are stubbed; everything else
// delegates to a real in-memory SQLite so unrelated checks stay valid.
// ---------------------------------------------------------------------------

/** Minimal shape of a bun:sqlite Statement returned by db.query() */
export type FakeStmt = {
  all: (...args: unknown[]) => unknown[];
  get: (...args: unknown[]) => unknown;
};

/** Partial shape of bun:sqlite Database that verify.ts touches */
export type FakeDb = {
  query: (sql: string) => FakeStmt;
  run: (sql: string) => void;
};

/** Delegate a real bun:sqlite statement, forwarding variadic params. */
export function delegateStmt(real: Database, sql: string): FakeStmt {
  return {
    all(...args: unknown[]) {
      const stmt = real.query(sql);
      return (
        args.length > 0 ? stmt.all(...(args as Parameters<typeof stmt.all>)) : stmt.all()
      ) as unknown[];
    },
    get(...args: unknown[]) {
      const stmt = real.query(sql);
      return (
        args.length > 0 ? stmt.get(...(args as Parameters<typeof stmt.get>)) : stmt.get()
      ) as unknown;
    },
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupVerifyTests() {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* already closed by a test */
    }
  });

  return {
    get db() {
      return db;
    },
  };
}
