import { expect, test } from "bun:test";
import { canonicalizeUrl } from "../../util/url-canonical.ts";
import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import {
  maxRegisteredIndexedSchemaVersion,
  RESOLVE_KEY_BACKFILL_CHUNK,
  runIndexedSchemaMigrations,
} from "./runner.ts";
import { freshDb, tableNames, userVersion } from "./testing/runner.test-helpers.ts";

// ---------------------------------------------------------------------------
// V52 — item.resolve_key backfill
// ---------------------------------------------------------------------------

test("V52 backfills resolve_key for rows indexed before the column existed", () => {
  const db = freshDb();
  runIndexedSchemaMigrations(db, 51);
  // No resolve_key column at v51, so this is a genuine pre-migration row.
  db.query(
    `INSERT INTO item (id, service, type, external_id, title, body, body_preview,
       body_complete, url, canonical_url, modified_at, metadata, synced_at, pinned)
     VALUES ('github:pr-1','github','pull_request','pr-1','PR one','','',0,
       'https://github.com/o/r/pull/1?utm_source=x',NULL,1,'{}',1,0)`,
  ).run();
  runIndexedSchemaMigrations(db, 52);
  const row = db.query("SELECT resolve_key FROM item WHERE id = 'github:pr-1'").get() as {
    resolve_key: string | null;
  };
  expect(row.resolve_key).toBe(canonicalizeUrl("https://github.com/o/r/pull/1?utm_source=x"));
  expect(userVersion(db)).toBe(52);
  db.close();
});

test("V52 leaves resolve_key NULL for a row with neither url", () => {
  const db = freshDb();
  runIndexedSchemaMigrations(db, 51);
  db.query(
    `INSERT INTO item (id, service, type, external_id, title, body, body_preview,
       body_complete, url, canonical_url, modified_at, metadata, synced_at, pinned)
     VALUES ('nimbus:g-1','nimbus','glossary_term','g-1','Term','','',0,
       NULL,NULL,1,'{}',1,0)`,
  ).run();
  runIndexedSchemaMigrations(db, 52);
  const row = db.query("SELECT resolve_key FROM item WHERE id = 'nimbus:g-1'").get() as {
    resolve_key: string | null;
  };
  expect(row.resolve_key).toBeNull();
  db.close();
});

test("CURRENT_SCHEMA_VERSION is 121, so the newest step runs in production", () => {
  // Without this bump the step exists but never executes: runIndexedSchemaMigrations early-returns
  // once user_version >= targetVersion, and every production caller passes CURRENT_SCHEMA_VERSION.
  expect(CURRENT_SCHEMA_VERSION).toBe(121);
  const db = freshDb();
  runIndexedSchemaMigrations(db, 53);
  expect(tableNames(db)).toContain("item");
  const cols = db.query("PRAGMA table_info(item)").all() as Array<{ name: string }>;
  expect(cols.map((c) => c.name)).toContain("resolve_key");
  db.query(
    `INSERT INTO graph_entity (id, type, external_id, label, metadata)
     VALUES ('source_file:s1', 'source_file', 's1', 'x', '{"ownerCount":1}')`,
  ).run();
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const row = db.query("SELECT metadata FROM graph_entity WHERE id = 'source_file:s1'").get() as {
    metadata: string;
  };
  expect(row.metadata).toBe(JSON.stringify({ ownership: { ownerCount: 1 } }));
  db.close();
});

test("CURRENT_SCHEMA_VERSION tracks the highest registered migration step", () => {
  // Derived from the step list, not hand-written on both sides — a hand-written constant here
  // would just be the same unverified claim as CURRENT_SCHEMA_VERSION itself, twice. A step
  // registered above CURRENT_SCHEMA_VERSION is inert in production (every real caller passes
  // CURRENT_SCHEMA_VERSION as the migration target, so runIndexedSchemaMigrations never reaches
  // it), while a CURRENT_SCHEMA_VERSION above the highest step points at a version nothing
  // creates. Either drift is a real bug; this test exists so it fails loudly instead of shipping
  // a database that is right in every test and wrong on a real machine.
  const maxStep = maxRegisteredIndexedSchemaVersion();
  expect(
    CURRENT_SCHEMA_VERSION,
    `registered steps reach V${String(maxStep)} but CURRENT_SCHEMA_VERSION is ` +
      `${String(CURRENT_SCHEMA_VERSION)}; bump it or the migration is inert`,
  ).toBe(maxStep);
});

test("V62 creates both vec_rowid join indexes through the runner", () => {
  // Same reasoning as the V55 case below: the SQL constant being right does not prove the step is
  // REGISTERED. An index registered under the wrong version, or not registered at all, still
  // leaves every query returning correct rows — just thousands of times slower — so nothing else
  // in this suite would go red. `search/vec-store-join-order.test.ts` owns the plan-level proof
  // that the index actually changes what SQLite does with it.
  const db = freshDb();
  const indexNames = (rel: string): string[] =>
    (db.query(`PRAGMA index_list(${rel})`).all() as Array<{ name: string }>).map((r) => r.name);
  runIndexedSchemaMigrations(db, 61);
  expect(indexNames("embedding_chunk")).not.toContain("idx_embedding_chunk_vec_rowid");
  expect(indexNames("session_memory")).not.toContain("idx_session_memory_vec_rowid");
  runIndexedSchemaMigrations(db, 62);
  expect(indexNames("embedding_chunk")).toContain("idx_embedding_chunk_vec_rowid");
  expect(indexNames("session_memory")).toContain("idx_session_memory_vec_rowid");
  expect(userVersion(db)).toBe(62);
  db.close();
});

test("V63 rebuilds fleet_brief with subject_key, backfilled to job_id, cascade intact", () => {
  // The SQL constant being right does not prove the step is registered, and a table REBUILD is
  // exactly where an ON DELETE CASCADE silently disappears — both are asserted here, through the
  // runner, on a database that already holds a pre-V63 brief.
  const db = freshDb();
  db.run("PRAGMA foreign_keys = ON");
  runIndexedSchemaMigrations(db, 62);
  db.run(
    `INSERT INTO fleet_run (id, started_at, host_power, host_source) VALUES ('r1', 1, 'ac', 'measured')`,
  );
  db.run(
    `INSERT INTO fleet_brief (id, run_id, job_id, agent_method, findings_json, created_at, expires_at)
     VALUES ('b1', 'r1', 'nightly', 'agents.catchup', '{}', 1, 999)`,
  );

  runIndexedSchemaMigrations(db, 63);
  expect(userVersion(db)).toBe(63);

  const row = db.query("SELECT subject_key FROM fleet_brief WHERE id = 'b1'").get() as {
    subject_key: string;
  };
  expect(row.subject_key).toBe("nightly");

  const idx = (db.query("PRAGMA index_list(fleet_brief)").all() as Array<{ name: string }>).map(
    (r) => r.name,
  );
  expect(idx).toContain("idx_fleet_brief_job");
  expect(idx).toContain("idx_fleet_brief_subject");
  expect(idx).toContain("idx_fleet_brief_run");
  expect(idx).toContain("idx_fleet_brief_expires");

  const stateCols = (
    db.query("PRAGMA table_info(fleet_job_state)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  expect(stateCols).toEqual(
    expect.arrayContaining([
      "sweep_kind",
      "sweep_cursor",
      "sweep_subjects_total",
      "sweep_empty_reason",
    ]),
  );
  const runCols = (db.query("PRAGMA table_info(fleet_run)").all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  expect(runCols).toEqual(
    expect.arrayContaining(["subjects_in_scope", "subjects_attempted", "subjects_completed"]),
  );

  db.run("DELETE FROM fleet_run WHERE id = 'r1'");
  const left = db.query("SELECT COUNT(*) AS n FROM fleet_brief").get() as { n: number };
  expect(left.n).toBe(0);
  db.close();
});

test("V55 creates pr_changed_file and pr_files_state through the runner", () => {
  // `pr-changed-file-v55.test.ts` execs `PR_CHANGED_FILE_V55_SQL` directly, so it proves the SQL
  // is right but NOT that the runner is wired to run it — a step registered under the wrong
  // version, or not registered at all, passes that test and ships a database with no tables. The
  // "CURRENT_SCHEMA_VERSION is 55" test above migrates all the way here but only asserts V54's
  // effect, so this is the first check that V55's own DDL actually executes in production.
  const db = freshDb();
  runIndexedSchemaMigrations(db, 54);
  expect(tableNames(db)).not.toContain("pr_changed_file");

  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const names = tableNames(db);
  expect(names).toContain("pr_changed_file");
  expect(names).toContain("pr_files_state");
  expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  db.close();
});

test("V52 leaves user_version unadvanced when the backfill throws", () => {
  const db = freshDb();
  runIndexedSchemaMigrations(db, 51);
  db.query(
    `INSERT INTO item (id, service, type, external_id, title, body, body_preview, body_complete,
       url, canonical_url, modified_at, metadata, synced_at, pinned)
     VALUES ('github:pr-2','github','pull_request','pr-2','PR two','','',0,
       'https://github.com/o/r/pull/2',NULL,1,'{}',1,0)`,
  ).run();
  // Poison the UPDATE the backfill must perform. The trigger is created BEFORE the migration runs,
  // and it fires on the resolve_key write that V52's backfill issues.
  db.query(
    `CREATE TRIGGER poison_resolve_key BEFORE UPDATE OF resolve_key ON item
     BEGIN SELECT RAISE(ABORT, 'boom'); END`,
  ).run();
  expect(() => runIndexedSchemaMigrations(db, 52)).toThrow();
  // The whole step is one db.transaction, so a throw mid-backfill rolls back the DDL AND the
  // version bump. A half-populated resolve_key at v52 would resolve some URLs and not others.
  expect(userVersion(db)).toBe(51);
  db.close();
});

test("V52 backfills every row across a chunk boundary (regression: OFFSET pagination skipped ~half the rows)", () => {
  const db = freshDb();
  runIndexedSchemaMigrations(db, 51);
  const rowCount = RESOLVE_KEY_BACKFILL_CHUNK + 3;
  db.transaction(() => {
    for (let i = 0; i < rowCount; i++) {
      db.query(
        `INSERT INTO item (id, service, type, external_id, title, body, body_preview,
           body_complete, url, canonical_url, modified_at, metadata, synced_at, pinned)
         VALUES (?, 'github', 'pull_request', ?, ?, '', '', 0, ?, NULL, 1, '{}', 1, 0)`,
      ).run(
        `github:pr-${String(i)}`,
        `pr-${String(i)}`,
        `PR ${String(i)}`,
        `https://github.com/o/r/pull/${String(i)}`,
      );
    }
  })();
  runIndexedSchemaMigrations(db, 52);
  const remaining = db.query("SELECT COUNT(*) AS c FROM item WHERE resolve_key IS NULL").get() as {
    c: number;
  };
  expect(remaining.c).toBe(0);
  // Spot-check a row from the middle of the range. This index sits inside the FIRST chunk (chunk
  // size is RESOLVE_KEY_BACKFILL_CHUNK), so it was never at risk from the broken OFFSET pagination —
  // the `remaining.c === 0` assertion above is what actually catches that regression. This just
  // confirms an arbitrary interior row got the right key.
  const midIndex = Math.floor(rowCount / 2);
  const midRow = db
    .query("SELECT resolve_key FROM item WHERE id = ?")
    .get(`github:pr-${String(midIndex)}`) as { resolve_key: string | null };
  expect(midRow.resolve_key).toBe(
    canonicalizeUrl(`https://github.com/o/r/pull/${String(midIndex)}`),
  );
  db.close();
});

test("V52 recreates item_fts_update after dropping it for the backfill", () => {
  const db = freshDb();
  runIndexedSchemaMigrations(db, 52);
  const trigger = db
    .query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'item_fts_update'")
    .get() as { name: string } | null;
  expect(trigger?.name).toBe("item_fts_update");
  db.close();
});

test("V52 backfill leaves FTS search working for a row that existed before the migration", () => {
  const db = freshDb();
  runIndexedSchemaMigrations(db, 51);
  // Inserted while item_fts_insert (created at V48) is live, so item_fts is populated for this row
  // exactly as it would be in production before the V52 backfill ever runs.
  db.query(
    `INSERT INTO item (id, service, type, external_id, title, body, body_preview,
       body_complete, url, canonical_url, modified_at, metadata, synced_at, pinned)
     VALUES ('github:pr-9','github','pull_request','pr-9','Widget PR','fixes the frobnicator','',0,
       'https://github.com/o/r/pull/9',NULL,1,'{}',1,0)`,
  ).run();
  runIndexedSchemaMigrations(db, 52);
  const hits = db
    .query("SELECT rowid FROM item_fts WHERE item_fts MATCH 'frobnicator'")
    .all() as Array<{ rowid: number }>;
  expect(hits).toHaveLength(1);
  db.close();
});
