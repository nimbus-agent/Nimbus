import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { QUERY_CACHE_SIZE, raiseQueryCacheLimit } from "./sqlite-query-cache.ts";
import { ensureFullSqlite } from "./sqlite-runtime.ts";

const limit = Database as unknown as { MAX_QUERY_CACHE_SIZE: number };
const original = limit.MAX_QUERY_CACHE_SIZE;
afterEach(() => {
  limit.MAX_QUERY_CACHE_SIZE = original;
});

/**
 * Runs `n` distinct `db.query()` statements, then reports whether `close(true)` succeeds. The
 * statements are held, as a caller's closure would: an unreferenced uncached one may be freed by a
 * garbage collection first, which is why the leak shows only sometimes in a real run.
 */
function closesAfter(n: number): string {
  const db = new Database(":memory:");
  db.run("CREATE TABLE t (a)");
  const held: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const stmt = db.query(`SELECT a + ${String(i)} FROM t`);
    stmt.get();
    held.push(stmt);
  }
  try {
    db.close(true);
    return "closed";
  } catch (e) {
    for (const stmt of held) (stmt as { finalize(): void }).finalize();
    db.close(true);
    return String(e);
  } finally {
    held.length = 0;
  }
}

describe("the db.query() cache limit", () => {
  test("the premise: past Bun's limit of 20, a query statement keeps the database open", () => {
    limit.MAX_QUERY_CACHE_SIZE = 20;
    expect(closesAfter(20)).toBe("closed");
    expect(closesAfter(21)).toContain("database is locked");
  });

  test("raised, hundreds of distinct queries are all finalized by close", () => {
    limit.MAX_QUERY_CACHE_SIZE = 20;
    raiseQueryCacheLimit(limit);
    expect(limit.MAX_QUERY_CACHE_SIZE).toBe(QUERY_CACHE_SIZE);
    expect(closesAfter(800)).toBe("closed");
  });

  test("never lowers a limit already set higher", () => {
    const target = { MAX_QUERY_CACHE_SIZE: QUERY_CACHE_SIZE * 2 };
    raiseQueryCacheLimit(target);
    expect(target.MAX_QUERY_CACHE_SIZE).toBe(QUERY_CACHE_SIZE * 2);
  });

  test("ensureFullSqlite raises it, in every process that opens a database", () => {
    limit.MAX_QUERY_CACHE_SIZE = 20;
    ensureFullSqlite();
    expect(limit.MAX_QUERY_CACHE_SIZE).toBe(QUERY_CACHE_SIZE);
  });
});
