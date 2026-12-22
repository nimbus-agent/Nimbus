import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SessionMemoryStore } from "./session-memory-store.ts";

/** Minimal schema with session_memory table and user_version set to 5 (< 10).
 *  This exercises the ensureReady() → uv < 10 → return false path.
 */
function createUnreadyDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_memory (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      chunk_text    TEXT NOT NULL,
      vec_rowid     INTEGER NOT NULL DEFAULT 0,
      role          TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_memory_session ON session_memory(session_id);
    CREATE INDEX IF NOT EXISTS idx_session_memory_created ON session_memory(created_at);
    PRAGMA user_version = 5;
  `);
  return db;
}

// ---------------------------------------------------------------
// Tests that run regardless of VEC_AVAILABLE:
// exercise all the "schema not ready" early-return paths
// ---------------------------------------------------------------
describe("SessionMemoryStore — schema not ready (uv < 10)", () => {
  let db: Database;

  beforeEach(() => {
    db = createUnreadyDb();
  });

  afterEach(() => {
    db.close();
  });

  test("append returns immediately when schema version < 10", async () => {
    const store = new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => new Float32Array(384).fill(0.5),
    });
    // Should not throw; no rows inserted
    await store.append({ sessionId: "s1", text: "hello", role: "user", createdAt: 1 });
    const count = (db.query("SELECT COUNT(*) AS n FROM session_memory").get() as { n: number }).n;
    expect(count).toBe(0);
  });

  test("recall returns [] when schema version < 10", async () => {
    const store = new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => new Float32Array(384).fill(0.5),
    });
    const result = await store.recall("s1", "query", 4);
    expect(result).toEqual([]);
  });

  test("getRecentTurns returns [] when schema version < 10", async () => {
    const store = new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => new Float32Array(384).fill(0.5),
    });
    const result = await store.getRecentTurns("s1", 10);
    expect(result).toEqual([]);
  });

  test("pruneExpired returns 0 when schema version < 10", () => {
    const store = new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => null,
    });
    const pruned = store.pruneExpired(1000, Date.now());
    expect(pruned).toBe(0);
  });

  test("deleteSession returns immediately when schema version < 10", () => {
    const store = new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => null,
    });
    // Insert a row directly to verify it is NOT deleted
    db.exec(
      `INSERT INTO session_memory (session_id, chunk_text, vec_rowid, role, created_at)
       VALUES ('s1', 'direct-insert', 0, 'user', 1)`,
    );
    store.deleteSession("s1");
    const count = (db.query("SELECT COUNT(*) AS n FROM session_memory").get() as { n: number }).n;
    expect(count).toBe(1);
  });

  test("listSessions returns [] when schema version < 10", () => {
    const store = new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => null,
    });
    const sessions = store.listSessions();
    expect(sessions).toEqual([]);
  });
});
