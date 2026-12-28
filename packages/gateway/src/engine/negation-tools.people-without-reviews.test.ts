import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertGraphRelation } from "../graph/relationship-graph.ts";
import { agentRequestContext } from "./agent-request-context.ts";
import { drainNegationDisclosures } from "./negation-disclosure.ts";
import { freshIndex, mkTools } from "./testing/negation-tools.test-helpers.ts";

function insertGraphEntity(db: Database, type: string, externalId: string, label: string): string {
  const id = `entity-${type}-${externalId}`;
  db.query(`INSERT INTO graph_entity (id, type, external_id, label) VALUES (?1, ?2, ?3, ?4)`).run(
    id,
    type,
    externalId,
    label,
  );
  return id;
}

function seedPersonWithReview(db: Database, id: string, createdAt: number): void {
  db.run(`INSERT INTO person (id, linked) VALUES (?, 1)`, [id]);
  const entity = insertGraphEntity(db, "person", id, id);
  const reviewedTarget = insertGraphEntity(db, "pr", `pr-${id}`, `pr-${id}`);
  upsertGraphRelation(db, entity, reviewedTarget, "reviewed", createdAt);
}

function seedPersonWithoutReview(db: Database, id: string): void {
  db.run(`INSERT INTO person (id, linked) VALUES (?, 1)`, [id]);
  insertGraphEntity(db, "person", id, id);
}

// No `graph_entity` row at all — this is what `countNotReviewedExclusions` counts as an
// exclusion ("no graph entity of the required type"), NOT a person who simply has no `reviewed`
// edge (that person still appears correctly in the result set, per `seedPersonWithoutReview`).
function seedPersonNoGraphEntity(db: Database, id: string): void {
  db.run(`INSERT INTO person (id, linked) VALUES (?, 1)`, [id]);
}

describe("findPeopleWithoutReviews", () => {
  test("a refusal records a disclosure AND embeds it in the payload, remediation is surface-neutral", async () => {
    const { index, db } = freshIndex(); // no reviewed edges at all
    const tools = mkTools(index);
    const drained = await agentRequestContext.run({}, async () => {
      const out = (await tools["findPeopleWithoutReviews"]?.execute?.({})) as {
        refused?: boolean;
        status?: string;
        disclosure?: string;
        remediation?: string;
        note?: string;
      };
      expect(out.refused).toBe(true);
      expect(out.status).toBe("refused");
      expect(out.disclosure).toContain("findPeopleWithoutReviews could not be verified");
      // The remediation string must not tell a model/MCP client to use a CLI flag that does not
      // exist where they are running (spec ruling 3).
      expect(out.remediation).toContain("widen the time window");
      expect(out.note).toContain("Do not answer the question from ranked search instead");
      return drainNegationDisclosures();
    });
    expect(drained).toHaveLength(1);
    expect(drained[0]).toContain("no `reviewed` edges are indexed");
    db.close();
  });

  test("exclusions are recorded; a clean result records nothing, and projects the documented shape", async () => {
    const { index, db } = freshIndex();
    seedPersonWithReview(db, "reviewer", 1000);
    seedPersonWithoutReview(db, "silent");
    seedPersonNoGraphEntity(db, "ungraphed");
    const tools = mkTools(index);
    const drained = await agentRequestContext.run({}, async () => {
      const out = (await tools["findPeopleWithoutReviews"]?.execute?.({})) as {
        people?: Array<Record<string, unknown>>;
        disclosure?: string;
      };
      expect(out.people).toHaveLength(1);
      const row = out.people?.[0];
      expect(row).toEqual({ id: "silent", displayName: null, canonicalEmail: null });
      // See `findPrsNotTouching`'s equivalent test for why both the embedded copy (here) and the
      // recorded copy (asserted on `drained` below) must be checked.
      expect(out.disclosure).toContain("1 excluded (no graph entity of the required type)");
      return drainNegationDisclosures();
    });
    expect(drained).toHaveLength(1);
    expect(drained[0]).toContain("1 excluded (no graph entity of the required type)");

    const clean = freshIndex();
    seedPersonWithReview(clean.db, "only-reviewer", 1000);
    const cleanTools = mkTools(clean.index);
    const none = await agentRequestContext.run({}, async () => {
      await cleanTools["findPeopleWithoutReviews"]?.execute?.({});
      return drainNegationDisclosures();
    });
    expect(none).toEqual([]);
    clean.db.close();
    db.close();
  });

  test("sinceDays converts to an epoch-ms lower bound at the tool boundary", async () => {
    const { index, db } = freshIndex();
    const now = Date.now();
    // Reviewed 3 days ago: INSIDE a 7-day window, so this person has reviewed recently and must
    // NOT appear in the "without reviews" result.
    seedPersonWithReview(db, "recent-reviewer", now - 3 * 86_400_000);
    // Reviewed 20 days ago: OUTSIDE a 7-day window, so within that window this person counts as
    // "has not reviewed" and must appear.
    seedPersonWithReview(db, "stale-reviewer", now - 20 * 86_400_000);
    const tools = mkTools(index);
    const out = (await tools["findPeopleWithoutReviews"]?.execute?.({ sinceDays: 7 })) as {
      people?: Array<{ id: string }>;
      refused?: boolean;
    };
    // A wrong day->ms conversion (e.g. a missing `* 86_400_000`) shrinks the window to
    // milliseconds, so NEITHER review would satisfy a windowed substrate probe that tight and the
    // call would wrongly refuse; a conversion that instead leaves the window effectively
    // unbounded would wrongly include `recent-reviewer` below. Asserting on WHICH person comes
    // back — not merely that the call refused or didn't — catches both failure modes; the
    // now-removed predecessor of this test asserted only `refused === true`, which almost any
    // multiplier (including a missing one) still satisfies near "now".
    expect(out.refused).not.toBe(true);
    expect(out.people?.map((p) => p.id)).toEqual(["stale-reviewer"]);
    db.close();
  });

  test("a pathologically large sinceDays never hands the query a non-finite bound", async () => {
    // Verified: `Date.now() - Math.floor(1e308) * 86_400_000 === -Infinity` with no clamp.
    // A day count this large means "ever" (same as omitting `sinceDays`), so the call must
    // behave like the unbounded case — refuse only because there is no `reviewed` substrate at
    // all, never because a non-finite bound reached the query.
    const { index, db } = freshIndex();
    const tools = mkTools(index);
    const out = (await tools["findPeopleWithoutReviews"]?.execute?.({
      sinceDays: 1e308,
    })) as { refused?: boolean; status?: string };
    expect(out.refused).toBe(true);
    expect(out.status).toBe("refused");
    db.close();

    const { index: index2, db: db2 } = freshIndex();
    seedPersonWithReview(db2, "reviewer", 1000);
    const tools2 = mkTools(index2);
    const out2 = (await tools2["findPeopleWithoutReviews"]?.execute?.({
      sinceDays: 1e308,
    })) as { refused?: boolean; people?: Array<{ id: string }> };
    // With a `reviewed` substrate present, a finite (clamped) bound behaves like "ever": the
    // reviewer from 1000ms after the epoch is well inside it, so the call must not refuse and
    // must not include them in the "without reviews" result.
    expect(out2.refused).not.toBe(true);
    expect(out2.people?.map((p) => p.id)).toEqual([]);
    db2.close();
  });
});
