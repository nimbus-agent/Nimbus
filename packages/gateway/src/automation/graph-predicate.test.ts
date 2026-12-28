import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { upsertIndexedItemForSync } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import {
  countItemsMatchingGraphPredicate,
  GRAPH_RELATION_KINDS,
  type GraphPredicate,
  graphPredicateMatcher,
  listCandidateGraphRelations,
  parseGraphPredicate,
} from "./graph-predicate.ts";

describe("parseGraphPredicate", () => {
  test("accepts a well-formed owned_by predicate with a person target", () => {
    const raw = JSON.stringify({
      relation: "owned_by",
      target: { type: "person", externalId: "gh:42" },
    });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.predicate.relation).toBe("owned_by");
      expect(parsed.predicate.target).toEqual({ type: "person", externalId: "gh:42" });
    }
  });

  test("accepts upstream_of with a generic entity target", () => {
    const raw = JSON.stringify({
      relation: "upstream_of",
      target: { type: "repo", externalId: "github:acme/svc" },
    });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(true);
  });

  test("accepts downstream_of", () => {
    const raw = JSON.stringify({
      relation: "downstream_of",
      target: { type: "repo", externalId: "github:acme/svc" },
    });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(true);
  });

  test("rejects malformed JSON", () => {
    const parsed = parseGraphPredicate("not json");
    expect(parsed.ok).toBe(false);
  });

  test("rejects unknown relation kind", () => {
    const raw = JSON.stringify({
      relation: "bogus",
      target: { type: "person", externalId: "x" },
    });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(false);
  });

  test("rejects empty externalId", () => {
    const raw = JSON.stringify({
      relation: "owned_by",
      target: { type: "person", externalId: "" },
    });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(false);
  });

  test("rejects missing target", () => {
    const raw = JSON.stringify({ relation: "owned_by" });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(false);
  });

  test("rejects non-string target type", () => {
    const raw = JSON.stringify({
      relation: "owned_by",
      target: { type: 42, externalId: "x" },
    });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(false);
  });

  test("rejects top-level JSON that is not an object (e.g. array)", () => {
    const parsed = parseGraphPredicate("[]");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toMatch(/JSON object/);
    }
  });

  test("rejects top-level JSON that is not an object (e.g. null)", () => {
    const parsed = parseGraphPredicate("null");
    expect(parsed.ok).toBe(false);
  });

  test("rejects target that is not an object (e.g. string)", () => {
    const raw = JSON.stringify({ relation: "owned_by", target: "not-an-object" });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toMatch(/must be an object/);
    }
  });

  test("rejects target that is an array", () => {
    const raw = JSON.stringify({ relation: "owned_by", target: ["person", "gh:42"] });
    const parsed = parseGraphPredicate(raw);
    expect(parsed.ok).toBe(false);
  });
});

describe("listCandidateGraphRelations", () => {
  test("returns exactly the three logical relation kinds", () => {
    const kinds = listCandidateGraphRelations();
    expect(kinds).toHaveLength(3);
    expect(kinds.map((k) => k.relation).sort((a, b) => a.localeCompare(b))).toEqual([
      "downstream_of",
      "owned_by",
      "upstream_of",
    ]);
  });

  test("exposes an underlying-relation-type mapping per kind", () => {
    const kinds = listCandidateGraphRelations();
    for (const k of kinds) {
      expect(k.underlyingRelationTypes.length).toBeGreaterThan(0);
      for (const t of k.underlyingRelationTypes) {
        expect(typeof t).toBe("string");
        expect(t.length).toBeGreaterThan(0);
      }
    }
  });

  test("GRAPH_RELATION_KINDS and listCandidateGraphRelations agree", () => {
    const listed = listCandidateGraphRelations()
      .map((k) => k.relation)
      .sort((a, b) => a.localeCompare(b));
    const kinds = [...GRAPH_RELATION_KINDS].sort((a, b) => a.localeCompare(b));
    expect(listed).toEqual(kinds);
  });
});

function seededDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

const T0 = 1_700_000_000_000;

/** Whether `relation` holds between the item and the target once `edge` runs from the one to the other. */
function holds(
  relation: GraphPredicate["relation"],
  edge: { type: string; from: "item" | "target" },
): boolean {
  const db = seededDb();
  const item = upsertGraphEntity<string>(db, {
    type: "incident",
    externalId: "pagerduty:INC-1",
    label: "INC-1",
    service: "pagerduty",
  });
  const target = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "p-1",
    label: "Dana",
    service: "pagerduty",
  });
  const [from, to] = edge.from === "item" ? [item, target] : [target, item];
  upsertGraphRelation(db, from, to, edge.type, T0);
  const matches = graphPredicateMatcher(db, {
    relation,
    target: { type: "person", externalId: "p-1" },
  });
  return matches({ id: "pagerduty:INC-1", type: "incident" });
}

describe("graphPredicateMatcher", () => {
  test.each(["assigned", "authored", "opened", "posted"])("owned_by: a person %s it", (type) => {
    expect(holds("owned_by", { type, from: "target" })).toBe(true);
    expect(holds("owned_by", { type, from: "item" })).toBe(false);
  });

  test("owned_by: reviewing or resolving something does not make it theirs", () => {
    expect(holds("owned_by", { type: "reviewed", from: "target" })).toBe(false);
    expect(holds("owned_by", { type: "resolves", from: "target" })).toBe(false);
  });

  test("upstream_of and downstream_of read the same edges in opposite directions", () => {
    const type = "belongs_to";
    expect(holds("upstream_of", { type, from: "item" })).toBe(true);
    expect(holds("upstream_of", { type, from: "target" })).toBe(false);
    expect(holds("downstream_of", { type, from: "target" })).toBe(true);
    expect(holds("downstream_of", { type, from: "item" })).toBe(false);
  });

  test("an item the graph does not know matches nothing", () => {
    const target = { type: "person", externalId: "p-1" };
    const matches = graphPredicateMatcher(seededDb(), { relation: "owned_by", target });
    expect(matches({ id: "pagerduty:none", type: "incident" })).toBe(false);
  });
});

describe("countItemsMatchingGraphPredicate", () => {
  /** Dana's: two incidents and a pull request, one incident older than T0. Lee's: one incident. */
  function indexWithWork(): { db: Database; predicate: GraphPredicate } {
    const db = seededDb();
    const dana = resolvePersonForSync(db, { canonicalEmail: "dana@example.com" });
    if (dana === null) throw new Error("no person");
    const sync = (row: { type: string; externalId: string; at: number; assignee?: string }) =>
      upsertIndexedItemForSync(
        { db, depth: "full" },
        {
          service: row.type === "pr" ? "github" : "pagerduty",
          type: row.type,
          externalId: row.externalId,
          title: row.externalId,
          modifiedAt: row.at,
          syncedAt: row.at,
          ...(row.type === "pr" ? { authorId: dana } : {}),
          metadata: { assignee_emails: row.assignee === undefined ? [] : [row.assignee] },
        },
      );
    sync({ type: "incident", externalId: "old", at: T0 - 1, assignee: "dana@example.com" });
    sync({ type: "incident", externalId: "new", at: T0 + 1, assignee: "dana@example.com" });
    sync({ type: "incident", externalId: "other", at: T0 + 2, assignee: "lee@example.com" });
    sync({ type: "pr", externalId: "acme/web#1", at: T0 + 3 });
    return {
      db,
      predicate: { relation: "owned_by", target: { type: "person", externalId: dana } },
    };
  }

  test("counts what changed after the given time", () => {
    const work = indexWithWork();
    expect(countItemsMatchingGraphPredicate({ ...work, sinceMs: 0 })).toBe(3);
    expect(countItemsMatchingGraphPredicate({ ...work, sinceMs: T0 })).toBe(2);
    expect(countItemsMatchingGraphPredicate({ ...work, sinceMs: T0 + 3 })).toBe(0);
  });

  test("counts only the asked type of item", () => {
    const work = { ...indexWithWork(), sinceMs: T0 };
    expect(countItemsMatchingGraphPredicate({ ...work, itemType: "incident" })).toBe(1);
    expect(countItemsMatchingGraphPredicate({ ...work, itemType: "alert" })).toBe(0);
  });

  test("looks at the newest `maxScan` items only", () => {
    const work = { ...indexWithWork(), sinceMs: 0 };
    expect(countItemsMatchingGraphPredicate({ ...work, maxScan: 2 })).toBe(1);
    expect(countItemsMatchingGraphPredicate({ ...work, maxScan: 2, itemType: "incident" })).toBe(1);
  });
});
