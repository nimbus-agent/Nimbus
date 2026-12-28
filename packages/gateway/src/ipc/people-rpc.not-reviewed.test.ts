import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../test/helpers/rpc-harness.ts";
import { dispatchPeopleRpc, PeopleRpcError } from "./people-rpc.ts";
import { seedPerson } from "./testing/people-rpc.test-helpers.ts";

let graphEntitySeq = 0;
const nextGraphEntityId = (): string => {
  graphEntitySeq += 1;
  return `entity-${String(graphEntitySeq)}`;
};

/**
 * Neither `person.id` nor `item.id` joins to `graph_relation.from_id` directly — the real
 * populator upserts a `graph_entity` whose `external_id` is the person/item id and emits edges
 * FROM that entity's own primary key. Mirrors `index/negation-predicates.test.ts`'s seed helpers.
 */
function insertGraphEntity(db: Database, type: string, externalId: string, label: string): string {
  const id = nextGraphEntityId();
  db.query(`INSERT INTO graph_entity (id, type, external_id, label) VALUES (?1, ?2, ?3, ?4)`).run(
    id,
    type,
    externalId,
    label,
  );
  return id;
}

function insertGraphRelation(
  db: Database,
  fromEntityId: string,
  toEntityId: string,
  type: string,
  createdAt: number,
): void {
  db.query(
    `INSERT INTO graph_relation (from_id, to_id, type, weight, created_at)
     VALUES (?1, ?2, ?3, 1.0, ?4)`,
  ).run(fromEntityId, toEntityId, type, createdAt);
}

function seedPersonWithReview(db: Database, id: string, createdAt: number): void {
  seedPerson(db, { id });
  const personEntityId = insertGraphEntity(db, "person", id, id);
  const prEntityId = insertGraphEntity(db, "pr", `pr-${id}`, `pr-${id}`);
  insertGraphRelation(db, personEntityId, prEntityId, "reviewed", createdAt);
}

function seedPersonWithoutReview(db: Database, id: string): void {
  seedPerson(db, { id });
  insertGraphEntity(db, "person", id, id);
}

let fixture: RpcFixture;

beforeEach(() => {
  fixture = createRpcFixture();
});

afterEach(() => {
  fixture.cleanup();
});

function call(method: string, params: unknown): { kind: "hit"; value: unknown } | { kind: "miss" } {
  return dispatchPeopleRpc({ method, params, localIndex: fixture.localIndex });
}

describe("people.list — notReviewed param validation", () => {
  test("non-boolean notReviewed -> -32602, never silently ignored", () => {
    try {
      call("people.list", { notReviewed: "yes" });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(PeopleRpcError);
      expect((e as PeopleRpcError).rpcCode).toBe(-32602);
      expect((e as PeopleRpcError).message).toContain("notReviewed");
    }
  });

  test("null notReviewed reads as ABSENT, not an error", () => {
    seedPerson(fixture.db, { id: "p1" });
    const r = call("people.list", { notReviewed: null });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    // Plain path: bare array, unchanged from today.
    expect(Array.isArray(r.value)).toBe(true);
  });

  test("non-finite sinceMs -> -32602", () => {
    try {
      call("people.list", { notReviewed: true, sinceMs: Number.POSITIVE_INFINITY });
      throw new Error("expected throw");
    } catch (e) {
      expect((e as PeopleRpcError).rpcCode).toBe(-32602);
      expect((e as PeopleRpcError).message).toContain("sinceMs");
    }
  });

  test("non-number sinceMs -> -32602", () => {
    try {
      call("people.list", { notReviewed: true, sinceMs: "7d" });
      throw new Error("expected throw");
    } catch (e) {
      expect((e as PeopleRpcError).rpcCode).toBe(-32602);
      expect((e as PeopleRpcError).message).toContain("sinceMs");
    }
  });

  test("null sinceMs reads as ABSENT, not an error", () => {
    // notReviewed true + no reviewed edges anywhere -> refusal, not a validation error.
    const r = call("people.list", { notReviewed: true, sinceMs: null });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as { status?: string };
    expect(v.status).toBe("refused");
  });
});

describe("people.list — --not-reviewed", () => {
  test("refuses when no reviewed edges exist anywhere (empty substrate)", () => {
    seedPersonWithoutReview(fixture.db, "bob");
    const r = call("people.list", { notReviewed: true, sinceMs: 1 });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as {
      status?: string;
      reason?: string;
      message?: string;
      remediation?: string;
    };
    expect(v.status).toBe("refused");
    expect(v.reason).toBe("missing_substrate");
    expect(typeof v.message).toBe("string");
    expect(typeof v.remediation).toBe("string");
    expect(v).not.toHaveProperty("explain");
  });

  test("refusal carries explain when requested", () => {
    seedPersonWithoutReview(fixture.db, "bob");
    const r = call("people.list", { notReviewed: true, sinceMs: 1, explain: true });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as {
      status?: string;
      explain?: { sql: string; params: unknown[]; substrate: unknown };
    };
    expect(v.status).toBe("refused");
    expect(typeof v.explain?.sql).toBe("string");
    expect(Array.isArray(v.explain?.params)).toBe(true);
    expect(v.explain?.substrate).toBeDefined();
  });

  // Task 4 fix round 2, finding 1 (the real one): the previous test above cannot fail — `typeof
  // sql === "string"` and `Array.isArray(params)` are satisfied by the bare predicate SQL just as
  // much as by the composed one, so it never noticed the refusal path skipping Important 1's
  // fix. This test instead RUNS `explain.sql`/`explain.params` back against the fixture db and
  // asserts the row set, exactly like the success-path "explain.sql is the composed statement"
  // test above — the only way to prove the refusal path reports the COMPOSED statement
  // (`unlinkedOnly`'s `linked = 0` filter included) rather than the bare predicate subquery
  // (which would also return a LINKED person that could never appear in a real result).
  test("refusal's explain.sql is the composed statement, not the bare predicate subquery", () => {
    seedPersonWithoutReview(fixture.db, "bob");
    fixture.db.run("UPDATE person SET linked = 0 WHERE id = 'bob'");
    seedPersonWithoutReview(fixture.db, "carol"); // linked (default) — must be filtered OUT
    const r = call("people.list", {
      notReviewed: true,
      sinceMs: 1,
      unlinkedOnly: true,
      explain: true,
    });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as {
      status?: string;
      explain?: { sql: string; params: Array<string | number> };
    };
    expect(v.status).toBe("refused");
    expect(v.explain).toBeDefined();
    if (v.explain === undefined) return;
    const rows = fixture.db.query(v.explain.sql).all(...v.explain.params) as Array<{
      id: string;
    }>;
    // Both bob and carol trivially satisfy "not reviewed" (the substrate is empty), so the bare
    // predicate subquery alone would return BOTH. Only the composed statement's `linked = 0`
    // filter narrows this to bob.
    expect(rows.map((row) => row.id)).toEqual(["bob"]);
  });

  test("returns only people with no reviewed edge in the window, wrapped with gaps and meta", () => {
    seedPersonWithReview(fixture.db, "alice", Date.now());
    seedPersonWithoutReview(fixture.db, "bob");
    const r = call("people.list", {
      notReviewed: true,
      sinceMs: Date.now() - 7 * 86_400_000,
    });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as {
      people: Array<{ id: string }>;
      gaps: { excludedNoGraphEntity: number };
      meta: { limit: number; total: number };
    };
    expect(v.people.map((p) => p.id)).toEqual(["bob"]);
    expect(v.gaps).toEqual({ excludedNoGraphEntity: 0 });
    // Important 4 (Task 4 fix round 1): the negation wrapper carries `meta`, matching the
    // `index.queryItems` items path — omitting it left a LIMIT-truncated answer with no
    // truncation signal beside it.
    expect(v.meta).toEqual({ limit: 100, total: 1 });
    expect(v).not.toHaveProperty("explain");
  });

  test("meta.total reflects a LIMIT-truncated result, not the full matching count", () => {
    seedPersonWithReview(fixture.db, "eve", Date.now()); // non-empty substrate
    for (let i = 0; i < 5; i += 1) {
      seedPersonWithoutReview(fixture.db, `p${String(i)}`);
    }
    const r = call("people.list", { notReviewed: true, sinceMs: 1, limit: 2 });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as {
      people: Array<{ id: string }>;
      meta: { limit: number; total: number };
    };
    expect(v.people).toHaveLength(2);
    expect(v.meta).toEqual({ limit: 2, total: 2 });
  });

  // `meta.limit` must be the limit that RAN, not the one requested. `buildPersonListSql` clamps
  // to 1..500, so an unclamped handler would advertise `limit: 10000` beside a result set capped
  // at 500 — and the test above establishes exactly how `meta` is meant to be read: a caller
  // comparing `total` against `limit` to detect truncation would call a truncated answer
  // complete. Asserted on both ends of the clamp so a one-sided fix cannot pass.
  test("meta.limit reports the CLAMPED limit that ran, not an out-of-range requested one", () => {
    seedPersonWithReview(fixture.db, "eve", Date.now()); // non-empty substrate
    seedPersonWithoutReview(fixture.db, "bob");
    const high = call("people.list", { notReviewed: true, sinceMs: 1, limit: 10_000 });
    expect(high.kind).toBe("hit");
    if (high.kind !== "hit") return;
    expect((high.value as { meta: { limit: number } }).meta.limit).toBe(500);

    const low = call("people.list", { notReviewed: true, sinceMs: 1, limit: 0 });
    expect(low.kind).toBe("hit");
    if (low.kind !== "hit") return;
    expect((low.value as { meta: { limit: number } }).meta.limit).toBe(1);
  });

  // Important 1 (Task 4 fix round 1): `explain.sql` must be the COMPOSED statement that actually
  // shaped `people` — running it back against the same db must reproduce the SAME ids, never a
  // wider set that ignores `unlinkedOnly`/`limit`.
  test("explain.sql is the composed statement — running it directly reproduces the same ids", () => {
    seedPersonWithReview(fixture.db, "eve", Date.now()); // non-empty substrate, linked
    seedPersonWithoutReview(fixture.db, "bob");
    fixture.db.run("UPDATE person SET linked = 0 WHERE id = 'bob'");
    seedPersonWithoutReview(fixture.db, "carol"); // linked, graphed, no review
    const r = call("people.list", {
      notReviewed: true,
      sinceMs: 1,
      unlinkedOnly: true,
      limit: 5,
      explain: true,
    });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as {
      people: Array<{ id: string }>;
      explain: { sql: string; params: Array<string | number> };
    };
    expect(v.people.map((p) => p.id)).toEqual(["bob"]);
    const rows = fixture.db.query(v.explain.sql).all(...v.explain.params) as Array<{
      id: string;
    }>;
    expect(rows.map((row) => row.id)).toEqual(["bob"]);
  });

  // Important 3 (Task 4 fix round 1, controller ruling): a reviewed edge that exists but falls
  // OUTSIDE the query's own `--since` window must not make the probe pass — the probe must be
  // windowed the same way the query is, or a quiet recent window with only stale edges returns
  // every graphed person as a false "clean" answer instead of refusing.
  test("a reviewed edge OLDER than the window refuses rather than flooding false positives", () => {
    seedPersonWithReview(fixture.db, "alice", 500); // reviewed, but before the window starts
    seedPersonWithoutReview(fixture.db, "bob");
    const r = call("people.list", { notReviewed: true, sinceMs: 1_000 });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as { status?: string; reason?: string };
    expect(v.status).toBe("refused");
    expect(v.reason).toBe("missing_substrate");
  });

  test("a person with no graph entity is dropped from results but counted in gaps", () => {
    seedPersonWithReview(fixture.db, "alice", Date.now()); // non-empty substrate
    seedPersonWithoutReview(fixture.db, "bob");
    seedPerson(fixture.db, { id: "carol" }); // no graph_entity row at all
    const r = call("people.list", { notReviewed: true, sinceMs: 1 });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as { people: Array<{ id: string }>; gaps: { excludedNoGraphEntity: number } };
    expect(v.people.map((p) => p.id)).toEqual(["bob"]);
    expect(v.gaps).toEqual({ excludedNoGraphEntity: 1 });
  });

  test("unlinkedOnly composes with notReviewed", () => {
    seedPersonWithReview(fixture.db, "alice", Date.now()); // non-empty substrate
    seedPersonWithoutReview(fixture.db, "bob");
    fixture.db.run("UPDATE person SET linked = 0 WHERE id = 'bob'");
    seedPersonWithoutReview(fixture.db, "carol");
    fixture.db.run("UPDATE person SET linked = 1 WHERE id = 'carol'");
    const r = call("people.list", { notReviewed: true, sinceMs: 1, unlinkedOnly: true });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as { people: Array<{ id: string }> };
    expect(v.people.map((p) => p.id)).toEqual(["bob"]);
  });

  // Important 2 (Task 4 fix round 1): `gaps` must be scoped to the SAME `unlinkedOnly` the query
  // used. Unscoped, this exact setup reports `dave` (linked, ungraphed) in the count even though
  // `dave` could never have appeared in an `unlinkedOnly: true` result set.
  test("gaps is scoped to unlinkedOnly — a LINKED person's exclusion is not counted", () => {
    seedPersonWithReview(fixture.db, "eve", Date.now()); // non-empty substrate
    seedPersonWithoutReview(fixture.db, "bob");
    fixture.db.run("UPDATE person SET linked = 0 WHERE id = 'bob'");
    seedPerson(fixture.db, { id: "carol" }); // no graph_entity row, linked (default)
    seedPerson(fixture.db, { id: "dave" }); // no graph_entity row, unlinked
    fixture.db.run("UPDATE person SET linked = 0 WHERE id = 'dave'");
    const r = call("people.list", { notReviewed: true, sinceMs: 1, unlinkedOnly: true });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as { people: Array<{ id: string }>; gaps: { excludedNoGraphEntity: number } };
    expect(v.people.map((p) => p.id)).toEqual(["bob"]);
    // Only `dave` (unlinked, ungraphed) counts — `carol` (linked, ungraphed) is out of scope.
    expect(v.gaps).toEqual({ excludedNoGraphEntity: 1 });
  });

  test("no --since supplied defaults to sinceMs 0, meaning 'reviewed ever'", () => {
    seedPersonWithReview(fixture.db, "alice", 1); // reviewed at ts=1, long ago but > 0
    seedPersonWithoutReview(fixture.db, "bob");
    const r = call("people.list", { notReviewed: true });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as { people: Array<{ id: string }> };
    expect(v.people.map((p) => p.id)).toEqual(["bob"]);
  });

  // Round-2 re-review, red-proved: this test used to assert only `typeof sql === "string"` and
  // `Array.isArray(params)`, and a plain path whose explain was hardcoded to `SELECT 1` passed all
  // 51 tests in this file. The "no bare-vs-composed distinction on the plain path" reasoning is
  // true and does not reach far enough — an explain that silently drops `unlinkedOnly`/`limit` is
  // a defect class of its own, and only executing what was reported catches it. So this asserts
  // the same way the negation paths do: run the returned statement back and compare row sets.
  test("non-negation explain=true reports the statement that actually produced the rows", () => {
    seedPerson(fixture.db, { id: "p1" });
    seedPerson(fixture.db, { id: "p2" });
    fixture.db.run("UPDATE person SET linked = 0 WHERE id = 'p1'");
    const r = call("people.list", { explain: true, unlinkedOnly: true, limit: 1 });
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    const v = r.value as {
      people: Array<{ id: string }>;
      explain: { sql: string; params: Array<string | number> };
    };
    expect(v.people.map((p) => p.id)).toEqual(["p1"]);
    const rows = fixture.db.query(v.explain.sql).all(...v.explain.params) as Array<{ id: string }>;
    expect(rows.map((row) => row.id)).toEqual(["p1"]);
    // The caller's own scoping must be visible in what is reported, not merely honoured in the
    // answer: a reported statement missing them would re-run wider than the result it explains.
    expect(v.explain.sql).toContain("linked = 0");
    expect(v.explain.sql).toContain("LIMIT");
    expect(v.explain.params).toContain(1);
    expect(v).not.toHaveProperty("gaps");
  });

  test("plain call with no negation params returns the SAME bare array as before", () => {
    seedPerson(fixture.db, { id: "p1" });
    seedPerson(fixture.db, { id: "p2" });
    const r = call("people.list", {});
    expect(r.kind).toBe("hit");
    if (r.kind !== "hit") return;
    expect(Array.isArray(r.value)).toBe(true);
    const list = r.value as Array<{ id: string }>;
    expect(list.map((p) => p.id)).toEqual(["p1", "p2"]);
  });
});
