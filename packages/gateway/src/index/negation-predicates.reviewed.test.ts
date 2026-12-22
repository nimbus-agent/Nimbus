import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  buildNotReviewedSql,
  countNotReviewedExclusions,
  probeReviewed,
} from "./negation-predicates.ts";
import {
  insertGraphEntity,
  insertGraphRelation,
  makeDb,
  runIds,
} from "./testing/negation-predicates.test-helpers.ts";

const seedPersonWithReview = (db: Database, id: string, createdAt: number): void => {
  db.query(`INSERT INTO person (id, display_name) VALUES (?1, ?1)`).run(id);
  const personEntityId = insertGraphEntity(db, "person", id, id);
  const prEntityId = insertGraphEntity(db, "pr", `pr-${id}`, `pr-${id}`);
  insertGraphRelation(db, personEntityId, prEntityId, "reviewed", createdAt);
};

const seedPersonWithoutReview = (db: Database, id: string): void => {
  db.query(`INSERT INTO person (id, display_name) VALUES (?1, ?1)`).run(id);
  insertGraphEntity(db, "person", id, id);
};

/** No `graph_entity` row at all — distinct from `seedPersonWithoutReview`, which HAS one. */
const seedPersonNoGraphEntity = (db: Database, id: string): void => {
  db.query(`INSERT INTO person (id, display_name) VALUES (?1, ?1)`).run(id);
};

describe("buildNotReviewedSql", () => {
  test("a person WITH a recent reviewed edge is excluded", () => {
    const db = makeDb();
    seedPersonWithReview(db, "alice", 5_000);
    expect(runIds(db, buildNotReviewedSql(1_000))).toEqual([]);
    db.close();
  });

  test("a person with no reviewed edge is returned", () => {
    const db = makeDb();
    seedPersonWithoutReview(db, "bob");
    expect(runIds(db, buildNotReviewedSql(1_000))).toEqual(["bob"]);
    db.close();
  });

  test("a review OLDER than the cutoff does not count - the person is returned", () => {
    const db = makeDb();
    seedPersonWithReview(db, "carol", 500);
    expect(runIds(db, buildNotReviewedSql(1_000))).toEqual(["carol"]);
    db.close();
  });
});

// Same ruling as `countNoDownstreamIncidentExclusions`, over the person/reviewed bridge instead
// of the deployment/correlates_with one: the predicate's INNER JOIN to `graph_entity` silently
// drops a person with no graph entity of the required type, and it must not stay UNCOUNTED.
describe("countNotReviewedExclusions", () => {
  test("a person with no graph entity at all is absent from results and appears in the count", () => {
    const db = makeDb();
    seedPersonWithoutReview(db, "bob"); // HAS a person-typed graph entity, no reviewed edge.
    seedPersonNoGraphEntity(db, "carol"); // no graph_entity row at all.
    expect(runIds(db, buildNotReviewedSql(1_000))).toEqual(["bob"]);
    expect(countNotReviewedExclusions(db)).toEqual({ excludedNoGraphEntity: 1 });
    db.close();
  });

  test("a person WITH a person-typed graph entity is not counted, reviewed or not", () => {
    const db = makeDb();
    seedPersonWithReview(db, "alice", 5_000);
    expect(countNotReviewedExclusions(db)).toEqual({ excludedNoGraphEntity: 0 });
    db.close();
  });

  test("zero on an empty person table", () => {
    const db = makeDb();
    expect(countNotReviewedExclusions(db)).toEqual({ excludedNoGraphEntity: 0 });
    db.close();
  });
});

// Task 4 fix round 1, Important 2: `person.linked` IS a real column, and `people.list`'s own
// `unlinkedOnly` filter reads it — an earlier version of this predicate's doc comment denied this
// in the same sentence it named `unlinkedOnly`, and the count shipped unscoped as a result.
describe("countNotReviewedExclusions scope", () => {
  const insertUnlinkedNoGraphEntity = (db: Database, id: string): void => {
    db.query("INSERT INTO person (id, display_name, linked) VALUES (?1, ?1, 0)").run(id);
  };

  test("unlinkedOnly:true excludes an ungraphed LINKED person from the count", () => {
    const db = makeDb();
    seedPersonNoGraphEntity(db, "carol"); // linked (schema default), no graph_entity row.
    insertUnlinkedNoGraphEntity(db, "dave"); // unlinked, no graph_entity row.
    expect(countNotReviewedExclusions(db, { unlinkedOnly: true })).toEqual({
      excludedNoGraphEntity: 1,
    });
    db.close();
  });

  test("no scope (undefined) matches the previous unscoped behavior", () => {
    const db = makeDb();
    seedPersonNoGraphEntity(db, "carol");
    insertUnlinkedNoGraphEntity(db, "dave");
    expect(countNotReviewedExclusions(db)).toEqual({ excludedNoGraphEntity: 2 });
    db.close();
  });
});

// Task 4 fix round 1, Important 3 (controller ruling): the probe must be WINDOWED to match the
// exact filter the query applies, not a global all-time count. A global count can pass on edges
// that are all older than the query's own `sinceMs`, which is the state where "nobody reviewed in
// the window" and "no synced data for the window" are indistinguishable — and this predicate must
// refuse on that ambiguity rather than return every graphed person as a false "clean" answer.
describe("probeReviewed windowing", () => {
  test("unwindowed (no sinceMs) passes on a STALE reviewed edge — the original, test-only default", () => {
    const db = makeDb();
    seedPersonWithReview(db, "alice", 500);
    expect(probeReviewed(db).passed).toBe(true);
    db.close();
  });

  test("windowed probe FAILS when the only reviewed edge is older than sinceMs", () => {
    const db = makeDb();
    seedPersonWithReview(db, "alice", 500);
    const windowed = probeReviewed(db, 1_000);
    expect(windowed.passed).toBe(false);
    expect(windowed.rowCount).toBe(0);
    db.close();
  });

  test("windowed probe passes when a reviewed edge falls within sinceMs", () => {
    const db = makeDb();
    seedPersonWithReview(db, "alice", 5_000);
    const windowed = probeReviewed(db, 1_000);
    expect(windowed.passed).toBe(true);
    expect(windowed.rowCount).toBe(1);
    db.close();
  });

  // Task 4 fix round 2, Important 2: `probeSql` must be RUNNABLE AS PRINTED — a caller pasting it
  // into sqlite3 gets the same count `rowCount` already reports, not a bind error from an unbound
  // `?`. Proven here by literally running the returned `probeSql` back against the same db.
  test("windowed probeSql is self-contained — running it directly reproduces rowCount", () => {
    const db = makeDb();
    seedPersonWithReview(db, "alice", 5_000);
    seedPersonWithReview(db, "bob", 500); // outside the window — must not be counted
    const windowed = probeReviewed(db, 1_000);
    expect(windowed.probeSql).not.toContain("?");
    const row = db.query(windowed.probeSql).get() as { n: number };
    expect(row.n).toBe(windowed.rowCount);
    expect(row.n).toBe(1);
    db.close();
  });
});
