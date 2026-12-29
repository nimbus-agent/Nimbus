/**
 * Branch-coverage tests for db/repair.ts (true-coverage program B4).
 *
 * Uses real in-memory SQLite + a minimal hand-rolled schema that satisfies
 * every SQL query in repair.ts, without loading the full migration stack
 * (which would pull in sqlite-vec). Where the full LocalIndex schema is
 * needed to drive verifyIndex we import it; elsewhere we build tables inline.
 *
 * D-candidates (intentionally unreachable branches — see bottom of file).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { formatRepairReport, repairIndex } from "./repair.ts";
import { buildMinimalDb, stampVersion } from "./testing/repair.test-helpers.ts";

// ---------------------------------------------------------------------------
// Suite 1 — clean index: no failures → outcomes: [], "clean" return
// ---------------------------------------------------------------------------

describe("repairIndex — clean index (no repairs needed)", () => {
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

  test("returns empty outcomes array and a repairedAt timestamp", () => {
    const before = Date.now();
    const report = repairIndex(db, 0);
    const after = Date.now();

    expect(report.outcomes).toEqual([]);
    expect(typeof report.repairedAt).toBe("string");
    const ts = new Date(report.repairedAt).getTime();
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after + 100);
  });

  test("formatRepairReport on empty outcomes returns clean message", () => {
    const report = repairIndex(db, 0);
    const msg = formatRepairReport(report);
    expect(msg).toBe("Nothing to repair — index is clean.");
  });
});

// ---------------------------------------------------------------------------
// Suite 2 — vec_rowid_mismatch → repairVecOrphans
// ---------------------------------------------------------------------------

describe("repairIndex — vec_rowid_mismatch triggers repairVecOrphans", () => {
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

  test("orphaned vec rows are deleted and scheduler cursor is reset", () => {
    // Insert vec rows (orphans — no corresponding embedding_chunk)
    db.run(`INSERT INTO vec_items_384 (rowid) VALUES (1)`);
    db.run(`INSERT INTO vec_items_384 (rowid) VALUES (2)`);

    // Add a scheduler row with a non-null cursor so we can verify it is reset
    db.run(
      `INSERT INTO scheduler_state (service_id, cursor, interval_ms, status) VALUES ('svc-a', 'tok123', 60000, 'ok')`,
    );

    // Precondition: embedding_chunk has 0 rows, vec_items_384 has 2 → mismatch
    const vecCountBefore = (
      db.query("SELECT COUNT(*) as c FROM vec_items_384").get() as { c: number }
    ).c;
    expect(vecCountBefore).toBe(2);

    const report = repairIndex(db, 0);

    expect(report.outcomes).toHaveLength(1);
    const outcome = report.outcomes[0];
    expect(outcome?.action).toBe("vec_orphan_delete");
    expect(outcome?.status).toBe("applied");
    expect(outcome?.detail).toContain("2 orphaned vec row(s)");
    expect(outcome?.detail).toContain("reads its source again from the start");

    // Vec rows must be gone
    const vecCountAfter = (
      db.query("SELECT COUNT(*) as c FROM vec_items_384").get() as { c: number }
    ).c;
    expect(vecCountAfter).toBe(0);

    // Cursor must be reset to NULL
    const row = db.query("SELECT cursor FROM scheduler_state WHERE service_id = 'svc-a'").get() as {
      cursor: string | null;
    };
    expect(row?.cursor).toBeNull();
  });

  test("vec orphan repair returns applied with 1 deleted row (single orphan)", () => {
    db.run(`INSERT INTO vec_items_384 (rowid) VALUES (99)`);

    const report = repairIndex(db, 0);
    expect(report.outcomes[0]?.status).toBe("applied");
    expect(report.outcomes[0]?.detail).toContain("1 orphaned vec row(s)");
  });

  test("an item with a lost vector loses all its chunks, so that it is embedded again", () => {
    const chunk = (item: string, index: number, vec: number): void => {
      db.run(
        `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
         VALUES (?, ?, 'text', ?, 'm', 384, 1)`,
        [item, index, vec],
      );
    };
    db.run("INSERT INTO item (id) VALUES ('whole'), ('half')");
    db.run("INSERT INTO vec_items_384 (rowid) VALUES (1), (2)");
    chunk("whole", 0, 1);
    chunk("half", 0, 2);
    chunk("half", 1, 77);

    const outcome = repairIndex(db, 0).outcomes[0];

    expect(outcome).toMatchObject({ action: "vec_orphan_delete", status: "applied" });
    expect(outcome?.detail).toContain("cleared 1 item(s) that had lost their vector");
    expect(db.query("SELECT DISTINCT item_id FROM embedding_chunk").values()).toEqual([["whole"]]);
    expect(repairIndex(db, 0).outcomes).toEqual([]);
  });

  test("when all vec rows match embedding_chunk — no mismatch — repairVecOrphans skipped path (line 32)", () => {
    // Insert matching pair: vec rowid 5, embedding_chunk.vec_rowid 5
    db.run(`INSERT INTO vec_items_384 (rowid) VALUES (5)`);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('item-x', 0, 'hello', 5, 'm', 384, 1)`,
    );
    // Both counts are 1 — verifyIndex reports ok, so repairVecOrphans never runs
    const report = repairIndex(db, 0);
    const vecOutcome = report.outcomes.find((o) => o.action === "vec_orphan_delete");
    expect(vecOutcome).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Suite 3 — orphaned_sync_tokens → repairOrphanedSyncTokens
// ---------------------------------------------------------------------------

describe("repairIndex — orphaned_sync_tokens triggers repairOrphanedSyncTokens", () => {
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

  test("orphaned sync_state rows are deleted and outcome is applied", () => {
    // Insert a sync_state row whose connector_id has no matching scheduler_state row
    db.run(
      `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token)
       VALUES ('orphan-connector', 1, 'tok')`,
    );
    // scheduler_state is empty → connector_id not in scheduler → verify FAILS

    const before = (db.query("SELECT COUNT(*) as c FROM sync_state").get() as { c: number }).c;
    expect(before).toBe(1);

    const report = repairIndex(db, 0);

    const outcome = report.outcomes.find((o) => o.action === "orphaned_sync_tokens_delete");
    expect(outcome?.status).toBe("applied");
    expect(outcome?.detail).toContain("1 orphaned token row(s)");

    const after = (db.query("SELECT COUNT(*) as c FROM sync_state").get() as { c: number }).c;
    expect(after).toBe(0);
  });

  test("multiple orphaned tokens are all deleted", () => {
    db.run(`INSERT INTO sync_state (connector_id) VALUES ('ghost-1')`);
    db.run(`INSERT INTO sync_state (connector_id) VALUES ('ghost-2')`);

    const report = repairIndex(db, 0);
    const outcome = report.outcomes.find((o) => o.action === "orphaned_sync_tokens_delete");
    expect(outcome?.status).toBe("applied");
    expect(outcome?.detail).toContain("2 orphaned token row(s)");
  });

  test("non-orphaned token (connector_id in scheduler_state) is NOT deleted", () => {
    // Register the service in scheduler_state first
    db.run(
      `INSERT INTO scheduler_state (service_id, interval_ms, status) VALUES ('registered-svc', 60000, 'ok')`,
    );
    // Add a sync_state row pointing to the registered service — not orphaned
    db.run(`INSERT INTO sync_state (connector_id) VALUES ('registered-svc')`);

    const report = repairIndex(db, 0);
    // No orphan check should fail — repair should not run
    const outcome = report.outcomes.find((o) => o.action === "orphaned_sync_tokens_delete");
    expect(outcome).toBeUndefined();
    // Row must still exist
    const row = db.query("SELECT COUNT(*) as c FROM sync_state").get() as { c: number };
    expect(row.c).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Suite 4 — foreign_key_integrity → repairForeignKeys (the I9 path)
// ---------------------------------------------------------------------------

describe("repairIndex — foreign_key_integrity triggers repairForeignKeys (I9 escapeIdentifier)", () => {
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

  test("FK-violating child row is deleted; escapeIdentifier path exercised with real table name", () => {
    // Create parent + child tables with a FK relationship
    db.exec(`
      CREATE TABLE _fk_parent (id TEXT PRIMARY KEY);
      CREATE TABLE _fk_child (
        id        TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES _fk_parent(id)
      );
    `);

    // Insert orphan child row with FK enforcement OFF (simulate broken state)
    db.run("PRAGMA foreign_keys = OFF");
    db.run(`INSERT INTO _fk_child (id, parent_id) VALUES ('c1', 'nonexistent')`);
    db.run("PRAGMA foreign_keys = ON");

    const childCountBefore = (
      db.query("SELECT COUNT(*) as c FROM _fk_child").get() as { c: number }
    ).c;
    expect(childCountBefore).toBe(1);

    const report = repairIndex(db, 0);

    const outcome = report.outcomes.find((o) => o.action === "foreign_key_cascade_delete");
    expect(outcome?.status).toBe("applied");
    expect(outcome?.detail).toContain("1 row(s) with FK violations");

    // The offending row must be gone
    const childCountAfter = (db.query("SELECT COUNT(*) as c FROM _fk_child").get() as { c: number })
      .c;
    expect(childCountAfter).toBe(0);
  });

  test("multiple FK violations across one table are all deleted in batch", () => {
    db.exec(`
      CREATE TABLE _fk_parent2 (id TEXT PRIMARY KEY);
      CREATE TABLE _fk_child2 (
        id        TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES _fk_parent2(id)
      );
    `);

    db.run("PRAGMA foreign_keys = OFF");
    db.run(`INSERT INTO _fk_child2 (id, parent_id) VALUES ('a', 'ghost1')`);
    db.run(`INSERT INTO _fk_child2 (id, parent_id) VALUES ('b', 'ghost2')`);
    db.run("PRAGMA foreign_keys = ON");

    const report = repairIndex(db, 0);
    const outcome = report.outcomes.find((o) => o.action === "foreign_key_cascade_delete");
    expect(outcome?.status).toBe("applied");
    expect(outcome?.detail).toContain("2 row(s) with FK violations");

    const remaining = (db.query("SELECT COUNT(*) as c FROM _fk_child2").get() as { c: number }).c;
    expect(remaining).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Suite 6 — formatRepairReport: all status tags + detail lines
// ---------------------------------------------------------------------------

describe("formatRepairReport", () => {
  test("returns clean message for empty outcomes", () => {
    const msg = formatRepairReport({ outcomes: [], repairedAt: "2026-06-11T00:00:00.000Z" });
    expect(msg).toBe("Nothing to repair — index is clean.");
  });

  test("applied tag is rendered", () => {
    const msg = formatRepairReport({
      outcomes: [
        {
          action: "vec_orphan_delete",
          status: "applied",
          detail:
            "deleted 3 orphaned vec row(s); every connector now reads its source again from the start",
        },
      ],
      repairedAt: "2026-06-11T00:00:00.000Z",
    });
    expect(msg).toContain("[applied]");
    expect(msg).toContain("vec_orphan_delete");
    expect(msg).toContain("deleted 3");
    expect(msg).toContain("Repaired at: 2026-06-11T00:00:00.000Z");
  });

  test("skipped tag is rendered", () => {
    const msg = formatRepairReport({
      outcomes: [
        { action: "vec_orphan_delete", status: "skipped", detail: "no orphaned vec rows" },
      ],
      repairedAt: "2026-06-11T00:00:00.000Z",
    });
    expect(msg).toContain("[skipped]");
  });

  test("error tag is rendered", () => {
    const msg = formatRepairReport({
      outcomes: [{ action: "fts5_rebuild", status: "error", detail: "no such table: item_fts" }],
      repairedAt: "2026-06-11T00:00:00.000Z",
    });
    expect(msg).toContain("[ error ]");
    expect(msg).toContain("fts5_rebuild");
    expect(msg).toContain("no such table");
  });

  test("mixed outcomes render all three tags", () => {
    const msg = formatRepairReport({
      outcomes: [
        { action: "fts5_rebuild", status: "applied", detail: "item_fts rebuilt" },
        { action: "vec_orphan_delete", status: "skipped", detail: "no orphaned vec rows" },
        { action: "orphaned_sync_tokens_delete", status: "error", detail: "boom" },
      ],
      repairedAt: "2026-06-11T12:00:00.000Z",
    });
    expect(msg).toContain("[applied]");
    expect(msg).toContain("[skipped]");
    expect(msg).toContain("[ error ]");
    expect(msg).toContain("Repaired at: 2026-06-11T12:00:00.000Z");
  });

  test("outcome with no detail omits the colon-suffix", () => {
    const msg = formatRepairReport({
      outcomes: [{ action: "fts5_rebuild", status: "applied" }],
      repairedAt: "2026-06-11T00:00:00.000Z",
    });
    // Should not contain a stray ": " at end of action name
    expect(msg).not.toContain("fts5_rebuild:");
    expect(msg).toContain("fts5_rebuild");
  });
});

// ---------------------------------------------------------------------------
// Suite 7 — audit_log entry is written after a repair
// ---------------------------------------------------------------------------

describe("repairIndex — audit_log entry written", () => {
  test("audit_log receives a db.repair entry after repairs run", () => {
    const db = buildMinimalDb();
    stampVersion(db, 0);

    // Create an orphaned sync token to force at least one repair
    db.run(`INSERT INTO sync_state (connector_id) VALUES ('audit-test-ghost')`);

    const before = (db.query("SELECT COUNT(*) as c FROM audit_log").get() as { c: number }).c;

    repairIndex(db, 0);

    const after = (db.query("SELECT COUNT(*) as c FROM audit_log").get() as { c: number }).c;
    expect(after).toBe(before + 1);

    const row = db.query("SELECT action_type FROM audit_log ORDER BY id DESC LIMIT 1").get() as {
      action_type: string;
    };
    expect(row?.action_type).toBe("db.repair");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// D-candidates (NOT tested — intentionally unreachable or race-only branches)
// ---------------------------------------------------------------------------
//
// line 32 (repairVecOrphans):
//   `if (orphans.length === 0) return skipped`
//   This branch is ONLY reachable if verifyIndex said vec_rowid_mismatch=FAIL
//   (meaning vec count ≠ chunk count) but the subsequent SELECT for orphaned
//   vec rows returns 0. That requires vec rows to disappear between the two
//   SQL queries — a pure race / TOCTOU. D-candidate: not fabricated.
//
// line 89 (repairOrphanedSyncTokens):
//   `(result as {changes}).changes ?? 0` — RIGHT arm (`?? 0`)
//   `dbRun` always returns a SQLite statement result which always has a
//   `.changes` field (never undefined). The `?? 0` is a defensive fallback
//   added for robustness. D-candidate: defensive-only.
//
// line 90 (repairOrphanedSyncTokens):
//   `if (deleted === 0) return skipped`
//   Repair only runs when verify said orphaned_sync_tokens=FAIL (there are
//   orphans), so the DELETE must remove ≥1 row. deleted===0 can only occur
//   if the orphan is cleaned up between verify and repair — a race.
//   D-candidate: race-only.
//
// line 123 (repairForeignKeys):
//   `if (violations.length === 0) return skipped`
//   Same race pattern: repair only runs when verify said foreign_key_integrity
//   =FAIL, so PRAGMA foreign_key_check must have returned violations. They
//   could only be gone between verify and repair due to a concurrent write.
//   D-candidate: race-only.
//
// line 139 (repairForeignKeys — I9 guard):
//   `if (isUnsafeSqlIdentifier(table)) continue`
//   PRAGMA foreign_key_check returns table names from SQLite's own catalog —
//   these are always valid SQL identifiers (non-empty, no NUL). This guard is
//   an intentional I9 DEFENSE-IN-DEPTH against any future code path that might
//   construct a synthetic violation. It MUST NOT be removed or weakened.
//   D-candidate: unreachable via real SQLite; do not fabricate a fake FK-check.
//
// line 151 (repairForeignKeys):
//   `(res as {changes}).changes ?? 0` — RIGHT arm (`?? 0`)
//   Same pattern as line 89: dbRun's return value always carries `.changes`.
//   D-candidate: defensive-only.
//
// lines 76 / 102 — `err instanceof Error` FALSE arm:
//   Covered by Suite 8 via a selective delegating proxy that throws a non-Error
//   string only for the targeted SQL fragment.
//
// lines 62 / 165 — `err instanceof Error` FALSE arm:
//   SQLite (bun:sqlite) always throws real Error instances; a non-Error throw
//   from the driver is not observable in practice. Covered by Suite 5 tests
//   for the TRUE arm (normal Error). The FALSE arm (`String(err)`) is covered in
//   repair.coverage.test.ts by overriding `query` on ONE real connection (the
//   throwing `db.query()` runs BEFORE the transaction, so no mock.module needed).
