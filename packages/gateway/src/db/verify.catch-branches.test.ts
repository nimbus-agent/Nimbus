import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import {
  delegateStmt,
  type FakeDb,
  type FakeStmt,
  setupVerifyTests,
} from "./testing/verify.test-helpers.ts";
import { verifyIndex } from "./verify.ts";

setupVerifyTests();

/**
 * Build a fake Database that delegates all calls to a real backing DB except
 * for the one SQL fragment listed in `interceptSql`. For that fragment:
 *   - if `throwOnQuery` is set, `.all()` / `.get()` on the returned statement throws it
 *   - if `returnNullOnGet` is true, `.get()` returns null (for defensive ?? arms)
 *   - if `throwOnRun` is set, `db.run()` throws it (for dbRun-routed writes)
 */
function makeFakeDb(
  real: Database,
  opts: {
    interceptSql?: string;
    throwOnQuery?: unknown;
    returnNullOnGet?: boolean;
    throwOnRun?: unknown;
  } = {},
): Database {
  const fake: FakeDb = {
    query(sql: string): FakeStmt {
      const { interceptSql, throwOnQuery, returnNullOnGet } = opts;
      const shouldIntercept = interceptSql !== undefined && sql.includes(interceptSql);
      if (shouldIntercept && throwOnQuery !== undefined) {
        const thrown = throwOnQuery;
        return {
          all() {
            throw thrown;
          },
          get() {
            throw thrown;
          },
        };
      }
      if (shouldIntercept && returnNullOnGet === true) {
        return {
          all(...args: unknown[]) {
            return delegateStmt(real, sql).all(...args);
          },
          get() {
            return null;
          },
        };
      }
      return delegateStmt(real, sql);
    },
    run(sql: string): void {
      if (opts.throwOnRun !== undefined) {
        throw opts.throwOnRun;
      }
      real.run(sql);
    },
  };
  return fake as unknown as Database;
}

// ---------------------------------------------------------------------------
// Lines 35 TRUE + FALSE: checkIntegrity catch — Error and non-Error throws
// ---------------------------------------------------------------------------
describe("verifyIndex — integrity_check catch branches", () => {
  test("integrity_check catch TRUE arm: thrown Error → detail is err.message", () => {
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);
    const thrownErr = new Error("integrity query exploded");
    const fakeDb = makeFakeDb(real, {
      interceptSql: "integrity_check",
      throwOnQuery: thrownErr,
    });
    const result = verifyIndex(fakeDb, LocalIndex.SCHEMA_VERSION);
    const ic = result.findings.find((f) => f.label === "integrity_check");
    expect(ic?.status).toBe("fail");
    expect(ic?.detail).toBe("integrity query exploded");
    real.close();
  });

  test("integrity_check catch FALSE arm: thrown non-Error → detail is String(thrown)", () => {
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);
    const nonError: unknown = "integrity_check_boom_string";
    const fakeDb = makeFakeDb(real, {
      interceptSql: "integrity_check",
      throwOnQuery: nonError,
    });
    const result = verifyIndex(fakeDb, LocalIndex.SCHEMA_VERSION);
    const ic = result.findings.find((f) => f.label === "integrity_check");
    expect(ic?.status).toBe("fail");
    expect(ic?.detail).toBe("integrity_check_boom_string");
    real.close();
  });
});

// ---------------------------------------------------------------------------
// Line 59 FALSE: checkFts5Consistency catch — non-Error throw from dbRun
// (The TRUE arm / Error throw is already covered by the real-table test above;
// this adds the non-Error arm.)
// ---------------------------------------------------------------------------
describe("verifyIndex — fts5_consistency catch non-Error arm", () => {
  test("fts5 catch FALSE arm: db.run throws non-Error → detail is String(thrown)", () => {
    // We need item_fts to EXIST (so the check doesn't skip) but db.run to throw
    // a non-Error when the INSERT is attempted.
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);

    const nonError: unknown = 42;

    const fake: FakeDb = {
      query(sql: string): FakeStmt {
        return delegateStmt(real, sql);
      },
      run(_sql: string): void {
        throw nonError;
      },
    };

    const result = verifyIndex(fake as unknown as Database, LocalIndex.SCHEMA_VERSION);
    const fts = result.findings.find((f) => f.label === "fts5_consistency");
    expect(fts?.status).toBe("fail");
    expect(fts?.detail).toBe("42");
    real.close();
  });
});

// ---------------------------------------------------------------------------
// Lines 81 + 82: vecRow?.c ?? 0 and chunkRow?.c ?? 0 defensive ?? arms
// (both tables exist but .get() returns null/undefined — extremely defensive)
// ---------------------------------------------------------------------------
describe("verifyIndex — vec count defensive null arms", () => {
  test("vecRow null → vecCount defaults to 0, chunkRow null → chunkCount defaults to 0 → ok", () => {
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);

    // Ensure both tables exist in the real DB (skip if vec extension absent)
    const hasVec =
      real
        .query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='vec_items_384'`)
        .get() !== null;
    const hasChunk =
      real
        .query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='embedding_chunk'`)
        .get() !== null;

    if (!hasVec || !hasChunk) {
      real.close();
      return; // vec extension not loaded — skip gracefully
    }

    // Build a fake that returns null for both COUNT queries
    const fake: FakeDb = {
      query(sql: string): FakeStmt {
        if (sql.includes("COUNT(*)") && sql.includes("vec_items_384")) {
          return {
            all() {
              return [];
            },
            get() {
              return null;
            },
          };
        }
        if (sql.includes("COUNT(*)") && sql.includes("embedding_chunk")) {
          return {
            all() {
              return [];
            },
            get() {
              return null;
            },
          };
        }
        return delegateStmt(real, sql);
      },
      run(sql: string): void {
        real.run(sql);
      },
    };

    const result = verifyIndex(fake as unknown as Database, LocalIndex.SCHEMA_VERSION);
    const vec = result.findings.find((f) => f.label === "vec_rowid_mismatch");
    // Both default to 0 → counts equal → ok
    expect(vec?.status).toBe("ok");
    real.close();
  });
});

// ---------------------------------------------------------------------------
// Lines 99 TRUE + FALSE: checkVecRowidAlignment catch — Error and non-Error
// ---------------------------------------------------------------------------
describe("verifyIndex — vec catch branches", () => {
  test("vec catch TRUE arm: thrown Error → detail is err.message", () => {
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);

    const hasVec =
      real
        .query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='vec_items_384'`)
        .get() !== null;
    const hasChunk =
      real
        .query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='embedding_chunk'`)
        .get() !== null;

    if (!hasVec || !hasChunk) {
      real.close();
      return;
    }

    const thrownErr = new Error("vec count exploded");
    const fakeDb = makeFakeDb(real, {
      interceptSql: "COUNT(*)",
      throwOnQuery: thrownErr,
    });

    const result = verifyIndex(fakeDb, LocalIndex.SCHEMA_VERSION);
    const vec = result.findings.find((f) => f.label === "vec_rowid_mismatch");
    expect(vec?.status).toBe("fail");
    expect(vec?.detail).toBe("vec count exploded");
    real.close();
  });

  test("vec catch FALSE arm: thrown non-Error → detail is String(thrown)", () => {
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);

    const hasVec =
      real
        .query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='vec_items_384'`)
        .get() !== null;
    const hasChunk =
      real
        .query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='embedding_chunk'`)
        .get() !== null;

    if (!hasVec || !hasChunk) {
      real.close();
      return;
    }

    const nonError: unknown = "vec_count_boom";
    const fakeDb = makeFakeDb(real, {
      interceptSql: "COUNT(*)",
      throwOnQuery: nonError,
    });

    const result = verifyIndex(fakeDb, LocalIndex.SCHEMA_VERSION);
    const vec = result.findings.find((f) => f.label === "vec_rowid_mismatch");
    expect(vec?.status).toBe("fail");
    expect(vec?.detail).toBe("vec_count_boom");
    real.close();
  });
});

// ---------------------------------------------------------------------------
// Lines 196 TRUE + FALSE: checkForeignKeyIntegrity catch — Error and non-Error.
// db.run throws inside dbRun → dbRun rethrows → verify's catch fires.
// ---------------------------------------------------------------------------
describe("verifyIndex — fk catch branches", () => {
  test("fk catch TRUE arm: db.run throws Error → detail is err.message", () => {
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);

    const thrownErr = new Error("fk pragma exploded");

    const fake: FakeDb = {
      query(sql: string): FakeStmt {
        return delegateStmt(real, sql);
      },
      run(_sql: string): void {
        throw thrownErr;
      },
    };

    const result = verifyIndex(fake as unknown as Database, LocalIndex.SCHEMA_VERSION);
    const fk = result.findings.find((f) => f.label === "foreign_key_integrity");
    expect(fk?.status).toBe("fail");
    expect(fk?.detail).toBe("fk pragma exploded");
    real.close();
  });

  test("fk catch FALSE arm: db.run throws non-Error → detail is String(thrown)", () => {
    const real = new Database(":memory:");
    LocalIndex.ensureSchema(real);

    const nonError: unknown = "fk_boom_string";

    const fake: FakeDb = {
      query(sql: string): FakeStmt {
        return delegateStmt(real, sql);
      },
      run(_sql: string): void {
        throw nonError;
      },
    };

    const result = verifyIndex(fake as unknown as Database, LocalIndex.SCHEMA_VERSION);
    const fk = result.findings.find((f) => f.label === "foreign_key_integrity");
    expect(fk?.status).toBe("fail");
    expect(fk?.detail).toBe("fk_boom_string");
    real.close();
  });
});
