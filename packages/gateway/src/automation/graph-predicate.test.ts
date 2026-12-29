import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  deterministicGraphEntityId,
  upsertGraphEntity,
  upsertGraphRelation,
} from "../graph/relationship-graph.ts";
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
import { WATCHER_CONDITION_KINDS } from "./watcher-condition-kinds.ts";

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

  test("offers exactly the relations that something a watcher looks at can have", () => {
    const db = seededDb();
    const items = indexEverythingAWatcherLooksAt(db);
    for (const item of items) expect(edgeCount(db, item)).toBeGreaterThan(0);

    const nodes = db
      .query("SELECT type, external_id AS externalId FROM graph_entity")
      .all() as GraphPredicate["target"][];
    const possible = GRAPH_RELATION_KINDS.filter((relation) =>
      nodes.some((target) => items.some(graphPredicateMatcher(db, { relation, target }))),
    );
    expect(possible).toEqual(["owned_by"]);
    expect(listCandidateGraphRelations().map((r) => r.relation)).toEqual(possible);
  });
});

/**
 * One item of each type a watcher can look at, with all that the graph can link to it: the people of an incident, the
 * commit and the CI run of a deployment, and the deployment that came just before the alert and the incident.
 */
function indexEverythingAWatcherLooksAt(db: Database): { id: string; type: string }[] {
  const sha = "a1".repeat(20);
  const about = { service: "web", repo: "acme/web", project: "acme/web" };
  const sync = (
    service: string,
    type: string,
    externalId: string,
    modifiedAt: number,
    metadata: Record<string, unknown>,
  ) => {
    const row = { service, type, externalId, title: externalId, modifiedAt, syncedAt: modifiedAt };
    upsertIndexedItemForSync(
      { db, depth: "full" },
      { ...row, metadata: { ...about, ...metadata } },
    );
    return { id: `${service}:${externalId}`, type };
  };
  sync("github", "git_commit", `acme/web@${sha}`, T0, { sha });
  sync("github_actions", "ci_run", "acme/web#run-7", T0, { head_sha: sha });
  const deployment = { sha, run_id: "7", environment: "production", conclusion: "failure" };
  const people = { assignee_emails: ["dana@example.com"], resolved_by_email: "lee@example.com" };
  const opened = { status: "triggered", created_at: new Date(T0 + 60_000).toISOString() };
  const indexed = [
    sync("github-actions", "deployment", "acme/web/7", T0, deployment),
    sync("jira", "alert", "alert-1", T0 + 60_000, { ...opened, ...people }),
    sync("pagerduty", "incident", "INC-1", T0 + 60_000, { ...opened, ...people }),
  ];
  const watched = WATCHER_CONDITION_KINDS.map((k) => k.itemType);
  expect(new Set(indexed.map((i) => i.type))).toEqual(new Set(watched));
  return indexed;
}

function edgeCount(db: Database, item: { id: string; type: string }): number {
  const node = deterministicGraphEntityId(item.type, item.id);
  const row = db
    .query("SELECT COUNT(*) AS n FROM graph_relation WHERE from_id = ?1 OR to_id = ?1")
    .get(node) as { n: number };
  return row.n;
}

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
