import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { repairIndex } from "./repair.ts";
import { buildMinimalDb, stampVersion } from "./testing/repair.test-helpers.ts";

// ---------------------------------------------------------------------------
// Suite 5 — catch arms (lines 62/76/102/165 true-Error branch)
// Trigger by making verify report a FAIL, then dropping the table the repair
// needs so the repair SQL throws.
// ---------------------------------------------------------------------------

describe("repairIndex — catch arms produce error outcomes", () => {
  let db: Database;

  beforeEach(() => {
    db = buildMinimalDb();
    stampVersion(db, 0);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });

  test("repairVecOrphans catch arm — vec_items_384 is WITHOUT ROWID so rowid SELECT throws (line 62)", () => {
    // WITHOUT ROWID tables have no implicit rowid column.
    // verifyIndex's checkVecRowidAlignment does COUNT(*) (works fine) →
    // reports mismatch when counts differ.
    // repairVecOrphans then does SELECT v.rowid ... which throws on a WITHOUT
    // ROWID table → catch arm fires.
    db.run("DROP TABLE vec_items_384");
    db.exec(`
      CREATE TABLE vec_items_384 (
        vec_id INTEGER NOT NULL,
        PRIMARY KEY (vec_id)
      ) WITHOUT ROWID
    `);
    // Insert a row (COUNT=1) with embedding_chunk empty (COUNT=0) → mismatch
    db.run("INSERT INTO vec_items_384 (vec_id) VALUES (1)");

    const report = repairIndex(db, 0);
    const outcome = report.outcomes.find((o) => o.action === "vec_orphan_delete");
    expect(outcome?.status).toBe("error");
    expect(typeof outcome?.detail).toBe("string");
    expect((outcome?.detail ?? "").length).toBeGreaterThan(0);
  });

  test("repairFts5 catch arm — item_fts is a plain table so special INSERT throws (line 76)", () => {
    // verifyIndex's checkFts5Consistency checks tableExists then does
    //   INSERT INTO item_fts(item_fts) VALUES('integrity-check')
    // which throws on a non-fts5 table → fts5_consistency = fail.
    // repairFts5 then does
    //   INSERT INTO item_fts(item_fts) VALUES('rebuild')
    // which also throws on the same plain table → catch arm fires.
    // Keep item_fts as a plain table for BOTH verify and repair calls.
    db.exec("CREATE TABLE item_fts (other TEXT)");

    const report = repairIndex(db, 0);
    const outcome = report.outcomes.find((o) => o.action === "fts5_rebuild");
    expect(outcome?.status).toBe("error");
    expect(typeof outcome?.detail).toBe("string");
    expect((outcome?.detail ?? "").length).toBeGreaterThan(0);
  });

  test("repairOrphanedSyncTokens catch arm — sync_state lacks connector_id column (line 102)", () => {
    // Replace sync_state with a table lacking the connector_id column.
    // verifyIndex's checkOrphanedSyncTokens queries connector_id → throws →
    // orphaned_sync_tokens = fail.
    // repairOrphanedSyncTokens then DELETEs WHERE connector_id NOT IN ... →
    // also throws (no such column) → catch arm fires.
    db.run("DROP TABLE sync_state");
    db.exec("CREATE TABLE sync_state (bad_col TEXT PRIMARY KEY)");

    const report = repairIndex(db, 0);
    const outcome = report.outcomes.find((o) => o.action === "orphaned_sync_tokens_delete");
    expect(outcome?.status).toBe("error");
    expect(typeof outcome?.detail).toBe("string");
    expect((outcome?.detail ?? "").length).toBeGreaterThan(0);
  });

  test("repairForeignKeys catch arm — DELETE blocked by BEFORE trigger that raises (line 165)", () => {
    // Create parent + child tables with a FK, insert an orphan child (FK off),
    // then add a BEFORE DELETE trigger that raises an error so the repair
    // DELETE throws inside the transaction → catch arm fires.
    db.exec(`
      CREATE TABLE _fk_pb (id TEXT PRIMARY KEY);
      CREATE TABLE _fk_cb (
        id        TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES _fk_pb(id)
      );
    `);
    db.run("PRAGMA foreign_keys = OFF");
    db.run(`INSERT INTO _fk_cb (id, parent_id) VALUES ('x', 'ghost')`);
    db.run("PRAGMA foreign_keys = ON");

    // Add a trigger that unconditionally raises so repair's DELETE throws
    db.exec(`
      CREATE TRIGGER _fk_cb_block_delete
      BEFORE DELETE ON _fk_cb
      BEGIN
        SELECT RAISE(ABORT, 'delete blocked by test trigger');
      END
    `);

    const report = repairIndex(db, 0);
    const outcome = report.outcomes.find((o) => o.action === "foreign_key_cascade_delete");
    expect(outcome?.status).toBe("error");
    expect(typeof outcome?.detail).toBe("string");
    expect((outcome?.detail ?? "").length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Suite 8 — catch false-arms (lines 76 / 102): err instanceof Error FALSE branch
// Trigger by making verify produce a FAIL, then using a selective delegating
// proxy whose .run() throws a NON-Error only for the targeted SQL fragment,
// delegating all other .run() calls to a real backing db.
// ---------------------------------------------------------------------------

/** Minimal shape of a bun:sqlite Statement returned by db.query() */
type FakeStmt = {
  all: (...args: unknown[]) => unknown[];
  get: (...args: unknown[]) => unknown;
};

/** Partial shape of bun:sqlite Database that repair.ts touches */
type FakeRepairDb = {
  query: (sql: string) => FakeStmt;
  run: (sql: string, ...rest: unknown[]) => void;
  transaction: (fn: () => void) => () => void;
};

/** Delegate a real bun:sqlite statement, forwarding variadic params. */
function delegateRepairStmt(real: Database, sql: string): FakeStmt {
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

describe("repairIndex — catch false-arm: non-Error thrown from db.run", () => {
  test("repairFts5 false-arm (line 76): non-Error detail === String(thrown)", () => {
    // Real backing db: item_fts exists (as a plain table) so tableExists returns
    // true and checkFts5Consistency proceeds to the INSERT.  All other tables are
    // present so the remaining verify checks don't blow up.
    const real = buildMinimalDb();
    stampVersion(real, 0);
    real.exec("CREATE TABLE item_fts (other TEXT)");

    const nonError: unknown = "fts5 rebuild blew up";

    const fake: FakeRepairDb = {
      query(sql: string): FakeStmt {
        return delegateRepairStmt(real, sql);
      },
      run(sql: string, ...rest: unknown[]): void {
        // Intercept only the item_fts INSERT (both verify's integrity-check and
        // repair's rebuild).  All other .run() calls (PRAGMA foreign_keys, audit_log
        // INSERT, etc.) are delegated to the real backing db — forwarding bound
        // params so writeAuditEntry's parameterised INSERT actually executes.
        if (sql.includes("item_fts")) {
          throw nonError;
        }
        const realRun = real.run.bind(real) as unknown as (s: string, ...r: unknown[]) => void;
        realRun(sql, ...rest);
      },
      transaction(fn: () => void): () => void {
        return real.transaction(fn);
      },
    };

    const report = repairIndex(fake as unknown as Database, 0);
    const outcome = report.outcomes.find((o) => o.action === "fts5_rebuild");
    expect(outcome?.status).toBe("error");
    // String(nonError) === "fts5 rebuild blew up" — proves the FALSE arm executed
    expect(outcome?.detail).toBe(String(nonError));

    real.close();
  });

  test("repairOrphanedSyncTokens false-arm (line 102): non-Error detail === String(thrown)", () => {
    // Real backing db: sync_state has an orphaned row (connector_id not in
    // scheduler_state) so checkOrphanedSyncTokens returns fail.
    const real = buildMinimalDb();
    stampVersion(real, 0);
    real.run(
      `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token)
       VALUES ('orphan-ghost', 1, 'tok')`,
    );
    // scheduler_state is empty → connector_id not found → verify FAILS

    const nonError: unknown = "sync delete blew up";

    const fake: FakeRepairDb = {
      query(sql: string): FakeStmt {
        return delegateRepairStmt(real, sql);
      },
      run(sql: string, ...rest: unknown[]): void {
        // Intercept only the DELETE FROM sync_state write.  All other .run() calls
        // (PRAGMA foreign_keys = ON from checkForeignKeyIntegrity, audit_log
        // INSERT from writeAuditEntry, etc.) are delegated to the real db —
        // forwarding bound params so the parameterised audit INSERT executes.
        if (sql.includes("DELETE FROM sync_state")) {
          throw nonError;
        }
        const realRun = real.run.bind(real) as unknown as (s: string, ...r: unknown[]) => void;
        realRun(sql, ...rest);
      },
      transaction(fn: () => void): () => void {
        return real.transaction(fn);
      },
    };

    const report = repairIndex(fake as unknown as Database, 0);
    const outcome = report.outcomes.find((o) => o.action === "orphaned_sync_tokens_delete");
    expect(outcome?.status).toBe("error");
    // String(nonError) === "sync delete blew up" — proves the FALSE arm executed
    expect(outcome?.detail).toBe(String(nonError));

    real.close();
  });
});
