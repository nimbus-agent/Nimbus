import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { discoverClosedEpics } from "./theme-discover.ts";

function seedEpic(
  db: Database,
  p: {
    id: string;
    modifiedAt: number;
    statusCategory: string;
    issueType?: string;
    body?: string;
    bodyComplete?: number;
    resolvedAtMs?: number;
  },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body, body_complete,
                       metadata, modified_at, synced_at, pinned)
     VALUES (?, 'jira', 'issue', ?, 'T', ?, ?, ?, ?, 1, 0)`,
    [
      p.id,
      p.id.split(":")[1] ?? p.id,
      p.body ?? "some body",
      p.bodyComplete ?? 1,
      JSON.stringify({
        meta_v: 1,
        status_category: p.statusCategory,
        issue_type: p.issueType ?? "Epic",
        resolved_at_ms: p.resolvedAtMs ?? 5000,
      }),
      p.modifiedAt,
    ],
  );
}

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

test("discovers only CLOSED epics", () => {
  const db = freshDb();
  seedEpic(db, { id: "jira:A", modifiedAt: 10, statusCategory: "done" });
  seedEpic(db, { id: "jira:B", modifiedAt: 11, statusCategory: "canceled" });
  seedEpic(db, { id: "jira:C", modifiedAt: 12, statusCategory: "in_progress" });
  seedEpic(db, { id: "jira:D", modifiedAt: 13, statusCategory: "unknown" });

  const found = discoverClosedEpics(db, { after: 0, upTo: Number.MAX_SAFE_INTEGER, batchSize: 50 });
  expect(found.map((e) => e.itemId).sort()).toEqual(["jira:A", "jira:B"]);
  db.close();
});

test("skips non-epic issues", () => {
  const db = freshDb();
  seedEpic(db, { id: "jira:A", modifiedAt: 10, statusCategory: "done", issueType: "Bug" });
  expect(
    discoverClosedEpics(db, { after: 0, upTo: Number.MAX_SAFE_INTEGER, batchSize: 50 }),
  ).toEqual([]);
  db.close();
});

test("resumes strictly after the arrival number, and reads no further than the upper one", () => {
  // The three share modified_at = 10: only the arrival number tells them apart.
  const db = freshDb();
  seedEpic(db, { id: "jira:A", modifiedAt: 10, statusCategory: "done" });
  seedEpic(db, { id: "jira:B", modifiedAt: 10, statusCategory: "done" });
  seedEpic(db, { id: "jira:C", modifiedAt: 10, statusCategory: "done" });

  const found = discoverClosedEpics(db, {
    after: 1,
    upTo: 2,
    batchSize: 50,
  });
  expect(found.map((e) => e.itemId)).toEqual(["jira:B"]);
  db.close();
});

test("respects batchSize and returns rows in the order they arrived", () => {
  const db = freshDb();
  seedEpic(db, { id: "jira:C", modifiedAt: 30, statusCategory: "done" });
  seedEpic(db, { id: "jira:A", modifiedAt: 10, statusCategory: "done" });
  seedEpic(db, { id: "jira:B", modifiedAt: 20, statusCategory: "done" });

  const found = discoverClosedEpics(db, { after: 0, upTo: Number.MAX_SAFE_INTEGER, batchSize: 2 });
  expect(found.map((e) => e.itemId)).toEqual(["jira:C", "jira:A"]);
  db.close();
});

test("reports body truncation so the brief can count it", () => {
  const db = freshDb();
  seedEpic(db, { id: "jira:A", modifiedAt: 10, statusCategory: "done", bodyComplete: 0 });
  const [found] = discoverClosedEpics(db, {
    after: 0,
    upTo: Number.MAX_SAFE_INTEGER,
    batchSize: 50,
  });
  expect(found?.bodyComplete).toBe(false);
  db.close();
});

test("exposes the epic key children point at, and no connector service field", () => {
  // `epicKey` feeds affectedServicesForEpic. There is deliberately no `service`
  // field: a theme's service is the AFFECTED service, and surfacing the
  // connector one here is how that distinction gets lost.
  const db = freshDb();
  seedEpic(db, { id: "jira:A", modifiedAt: 10, statusCategory: "done" });
  const [found] = discoverClosedEpics(db, {
    after: 0,
    upTo: Number.MAX_SAFE_INTEGER,
    batchSize: 50,
  });
  expect(found?.epicKey).toBe("A");
  expect(found).not.toHaveProperty("service");
  db.close();
});

test("a non-jira row is never discovered, even with jira-shaped metadata", () => {
  // The Jira-only guarantee must be STRUCTURAL, not incidental. Today no
  // linear-sync row carries `issue_type`, so nothing leaks — but that is a
  // property of another module, not of this query. This row is deliberately
  // impossible-looking (a Linear item wearing Jira metadata) precisely so the
  // `service = 'jira'` predicate is what excludes it: delete that predicate and
  // this test goes red.
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body, body_complete,
                       metadata, modified_at, synced_at, pinned)
     VALUES ('linear:L1', 'linear', 'issue', 'L1', 'T', 'b', 1, ?, 10, 1, 0)`,
    [JSON.stringify({ meta_v: 1, status_category: "done", issue_type: "Epic" })],
  );
  expect(
    discoverClosedEpics(db, { after: 0, upTo: Number.MAX_SAFE_INTEGER, batchSize: 50 }),
  ).toEqual([]);
  db.close();
});

test("a NULL body comes back as an empty string, never null", () => {
  // The `body` column is nullable (an epic can be indexed with no body at
  // all); the discover row mapper must coalesce it rather than leak `null`
  // into DiscoveredEpic.body, which is typed as `string`.
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body, body_complete,
                       metadata, modified_at, synced_at, pinned)
     VALUES ('jira:NB', 'jira', 'issue', 'NB', 'T', NULL, 1, ?, 10, 1, 0)`,
    [JSON.stringify({ meta_v: 1, status_category: "done", issue_type: "Epic" })],
  );
  const [found] = discoverClosedEpics(db, {
    after: 0,
    upTo: Number.MAX_SAFE_INTEGER,
    batchSize: 50,
  });
  expect(found?.body).toBe("");
  db.close();
});

test("a non-JSON metadata row elsewhere in item does not break discoverClosedEpics (json_valid guard)", () => {
  // `service = 'jira'` alone does not guarantee `metadata` is valid JSON — a
  // bare `json_extract` on non-JSON TEXT raises `malformed JSON` in SQLite
  // (the exact bug fixed twice already on this branch, in cohort.ts and
  // epic-services.ts). This row must sit ALONGSIDE a real, discoverable epic
  // so the guard is proven to let the good row through, not just avoid a
  // crash on an empty result set.
  const db = freshDb();
  seedEpic(db, { id: "jira:GOOD", modifiedAt: 10, statusCategory: "done" });
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body, body_complete,
                       metadata, modified_at, synced_at, pinned)
     VALUES ('jira:BAD', 'jira', 'issue', 'BAD', 'T', 'b', 1, 'not json', 11, 1, 0)`,
  );
  const found = discoverClosedEpics(db, { after: 0, upTo: Number.MAX_SAFE_INTEGER, batchSize: 50 });
  expect(found.map((e) => e.itemId)).toEqual(["jira:GOOD"]);
  db.close();
});

test("a missing resolved_at_ms is absent, never 0", () => {
  // Same rule the ticket-depth contract set: 0 would read as 1970, and a
  // consumer must be able to tell "unresolved" from "resolved at the epoch".
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body, body_complete,
                       metadata, modified_at, synced_at, pinned)
     VALUES ('jira:N', 'jira', 'issue', 'N', 'T', 'b', 1, ?, 10, 1, 0)`,
    [JSON.stringify({ meta_v: 1, status_category: "done", issue_type: "Epic" })],
  );
  const [found] = discoverClosedEpics(db, {
    after: 0,
    upTo: Number.MAX_SAFE_INTEGER,
    batchSize: 50,
  });
  expect(found?.resolvedAtMs).toBeUndefined();
  db.close();
});
