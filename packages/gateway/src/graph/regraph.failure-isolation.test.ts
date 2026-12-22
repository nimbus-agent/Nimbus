import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { syncGraphFromIndexedItem } from "./graph-populator.ts";
import { type RegraphResult, regraphAllItems } from "./regraph.ts";
import { deterministicGraphEntityId } from "./relationship-graph.ts";
import { freshDb, insertRawItem } from "./testing/regraph.test-helpers.ts";

/** Every `graph_relation` row touching one entity, ignoring weight/created_at. */
function relationsTouching(
  db: Database,
  entityId: string,
): Array<{ type: string; from_id: string; to_id: string }> {
  return db
    .query(
      `SELECT type, from_id, to_id FROM graph_relation
        WHERE from_id = ? OR to_id = ?
        ORDER BY type, from_id, to_id`,
    )
    .all(entityId, entityId) as Array<{ type: string; from_id: string; to_id: string }>;
}

test("a corrupt metadata JSON row degrades to {} instead of aborting the backfill", () => {
  const db = freshDb();
  const now = Date.now();

  // Malformed metadata, inserted directly with db.run: insertRawItem always
  // JSON.stringifies, so it can never produce invalid JSON.
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, metadata, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      "github:acme/app#corrupt",
      "github",
      "issue",
      "acme/app#corrupt",
      "Corrupt metadata issue",
      "",
      now,
      now,
      "{not json",
    ],
  );

  // NULL metadata: same fallback path (`parseMetadata`'s early return), no
  // JSON.parse attempted at all.
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, metadata, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      "github:acme/app#nullmeta",
      "github",
      "issue",
      "acme/app#nullmeta",
      "Null metadata issue",
      "",
      now,
      now,
      null,
    ],
  );

  // Empty-string metadata: the other explicit early-return branch.
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, metadata, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      "github:acme/app#emptymeta",
      "github",
      "issue",
      "acme/app#emptymeta",
      "Empty metadata issue",
      "",
      now,
      now,
      "",
    ],
  );

  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#4",
    title: "Login broken",
    body: "",
    at: now,
  });

  let result: RegraphResult | undefined;
  expect(() => {
    result = regraphAllItems(db);
  }).not.toThrow();

  expect(result?.scanned).toBe(4);
  // All four rows are the graph-participating `issue` type: the metadata
  // fallback only affects what fields the sync reads, never whether the row
  // is graphed at all.
  expect(result?.graphed).toBe(4);

  // The valid item — indexed alongside three corrupt/null/empty metadata
  // siblings — still got graphed; the corrupt rows did not abort the pass.
  const validItemGraphed = (
    db
      .query("SELECT COUNT(*) AS n FROM graph_entity WHERE type = 'issue' AND external_id = ?")
      .get("github:acme/app#4") as { n: number }
  ).n;
  expect(validItemGraphed).toBe(1);
});

test("D1: a throw partway through a batch rolls back only that item — no item half-cleared", () => {
  const db = freshDb();
  const now = Date.now();
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#1",
    title: "Issue 1",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#2",
    title: "Issue 2",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#3",
    title: "Issue 3",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#101",
    title: "Fix 2",
    body: "closes #2",
    at: now,
  });

  // First pass: give issue #2 real edges (a `resolves` edge from the PR) so
  // there is something for a half-clear to destroy.
  regraphAllItems(db);

  const poisonItemId = "github:acme/app#2";
  const poisonEntityId = deterministicGraphEntityId("issue", poisonItemId);
  const beforeRelations = relationsTouching(db, poisonEntityId);
  expect(beforeRelations.length).toBeGreaterThan(0);

  // Second pass with batchSize 3: issues #1, #2, #3 land in ONE batch
  // (transaction). Issue #2's sync does the real clear+rebuild work and then
  // fails — whether the throw lands before or after the rebuild finishes,
  // the whole attempt must roll back atomically via the per-item savepoint,
  // leaving issue #2 exactly as it was before this pass, never half-cleared.
  const flaky: typeof syncGraphFromIndexedItem = (flakyDb, row, resolveServiceId) => {
    if (row.id === poisonItemId) {
      syncGraphFromIndexedItem(flakyDb, row, resolveServiceId);
      throw new Error("simulated failure after partial work");
    }
    syncGraphFromIndexedItem(flakyDb, row, resolveServiceId);
  };

  const result = regraphAllItems(db, { batchSize: 3, _syncItem: flaky });

  expect(result.scanned).toBe(4);
  expect(result.skipped).toBe(1);
  // Issue #1, #3 (siblings in the same batch) and the PR (separate batch,
  // different slice) all still landed.
  expect(result.graphed).toBe(3);

  // Issue #2 is left exactly as it was before the failed attempt — not
  // cleared-and-not-rebuilt.
  expect(relationsTouching(db, poisonEntityId)).toEqual(beforeRelations);
});

test("D2: a throwing row is skipped, not fatal — the rest of the backfill still completes", () => {
  const db = freshDb();
  const now = Date.now();
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#1",
    title: "Issue 1",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#2",
    title: "Issue 2",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#3",
    title: "Issue 3",
    body: "",
    at: now,
  });

  const poisonItemId = "github:acme/app#2";
  const throwing: typeof syncGraphFromIndexedItem = (throwingDb, row, resolveServiceId) => {
    if (row.id === poisonItemId) {
      throw new Error("simulated sync failure");
    }
    syncGraphFromIndexedItem(throwingDb, row, resolveServiceId);
  };

  const result = regraphAllItems(db, { _syncItem: throwing });

  // On unfixed code this throws out of regraphAllItems entirely (no catch),
  // so scanned/graphed/skipped never get returned.
  expect(result.scanned).toBe(3);
  expect(result.graphed).toBe(2);
  expect(result.skipped).toBe(1);

  const graphedIssues = (
    db.query("SELECT COUNT(*) AS n FROM graph_entity WHERE type = 'issue'").get() as {
      n: number;
    }
  ).n;
  expect(graphedIssues).toBe(2);
});

test("D3: graphed counts only rows whose sync actually wrote something", () => {
  const db = freshDb();
  const now = Date.now();
  insertRawItem(db, {
    service: "circleci",
    type: "ci_run",
    externalId: "build-1",
    title: "Build #1",
    body: "",
    at: now,
  });
  insertRawItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#9",
    title: "Issue 9",
    body: "",
    at: now,
  });
  // Both types satisfy `isItemLinkedGraphType`. A sync that writes nothing for a row (here a seam that
  // only handles issues, standing in for any type the populator has no branch for) must not be counted:
  // `graphed` is the connection's row-change counter, not a second hand-maintained type list.
  const issuesOnly: typeof syncGraphFromIndexedItem = (d, row, resolver) => {
    if (row.type === "issue") syncGraphFromIndexedItem(d, row, resolver);
  };

  const result = regraphAllItems(db, { _syncItem: issuesOnly });

  expect(result.scanned).toBe(2);
  expect(result.graphed).toBe(1);
  const ciRunEntities = (
    db.query("SELECT COUNT(*) AS n FROM graph_entity WHERE type = 'ci_run'").get() as { n: number }
  ).n;
  expect(ciRunEntities).toBe(0);
});
