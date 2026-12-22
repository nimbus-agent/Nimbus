import { expect, test } from "bun:test";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import {
  countByStatus,
  evidenceKey,
  listDecisions,
  markExtracted,
  markVetoed,
  readPassState,
  recordAttempt,
  replaceEvidence,
  selectPendingByPriority,
  selectSnippetUpgrades,
  setConfidence,
  writePassState,
} from "./decision-store.ts";
import { setupDecisionStoreTests } from "./testing/decision-store.test-helpers.ts";

const fixture = setupDecisionStoreTests();
const { candidate } = fixture;

test("upsertCandidate is idempotent on the same id", () => {
  candidate("a", 0.4);
  candidate("a", 0.4);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).total).toBe(1);
});

test("selectPendingByPriority returns highest priority first", () => {
  candidate("low", 0.1);
  candidate("high", 0.9);
  expect(
    selectPendingByPriority(fixture.db, 10, 0, BUILTIN_SOURCE_MAPPING).map((r) => r.id),
  ).toEqual(["high", "low"]);
});

test("selectPendingByPriority breaks ties by decided_at DESC", () => {
  candidate("older", 0.5, 1_000);
  candidate("newer", 0.5, 9_000);
  expect(
    selectPendingByPriority(fixture.db, 10, 0, BUILTIN_SOURCE_MAPPING).map((r) => r.id),
  ).toEqual(["newer", "older"]);
});

test("a row attempted more recently than the cooldown is skipped", () => {
  candidate("a", 0.5);
  recordAttempt(fixture.db, "a", 10_000);
  expect(selectPendingByPriority(fixture.db, 10, 9_000, BUILTIN_SOURCE_MAPPING)).toHaveLength(0);
  expect(selectPendingByPriority(fixture.db, 10, 11_000, BUILTIN_SOURCE_MAPPING)).toHaveLength(1);
});

test("a vetoed row is never re-selected", () => {
  candidate("a", 0.5);
  markVetoed(fixture.db, "a", 6_000);
  expect(selectPendingByPriority(fixture.db, 10, 0, BUILTIN_SOURCE_MAPPING)).toHaveLength(0);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).vetoed).toBe(1);
});

test("markExtracted stores alternatives as a round-trippable array", () => {
  candidate("a", 0.5);
  markExtracted(
    fixture.db,
    "a",
    {
      statement: "Adopt Postgres",
      rationale: "pool exhaustion",
      alternatives: ["stay on MySQL", "shard"],
      extractionSource: "llm",
    },
    6_000,
  );
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.alternatives).toEqual(["stay on MySQL", "shard"]);
  expect(row?.statement).toBe("Adopt Postgres");
});

test("selectSnippetUpgrades returns only snippet-sourced extracted rows, oldest attempt first", () => {
  candidate("a", 0.5);
  candidate("b", 0.5);
  const fields = {
    statement: "s",
    rationale: null,
    alternatives: [],
    extractionSource: "snippet",
  } as const;
  markExtracted(fixture.db, "a", fields, 6_000);
  markExtracted(fixture.db, "b", { ...fields, extractionSource: "llm" }, 6_000);
  recordAttempt(fixture.db, "a", 1_000);
  expect(selectSnippetUpgrades(fixture.db, 10, BUILTIN_SOURCE_MAPPING).map((r) => r.id)).toEqual([
    "a",
  ]);
});

test("replaceEvidence is idempotent and readable back through listDecisions", () => {
  candidate("a", 0.5);
  markExtracted(
    fixture.db,
    "a",
    { statement: "s", rationale: null, alternatives: [], extractionSource: "llm" },
    6_000,
  );
  const ev = [
    { kind: "pr", entityId: "e1", itemId: null, label: "#412", url: null, occurredAt: 7_000 },
  ] as const;
  replaceEvidence(fixture.db, "a", ev);
  replaceEvidence(fixture.db, "a", ev);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.evidence).toHaveLength(1);
  expect(row?.evidence[0]?.label).toBe("#412");
});

// Regression: `decision_evidence` was keyed on (decision_id, kind, label).
// `label` is an item TITLE, so two distinct PRs sharing a title and
// corroborating one decision collided and the second silently replaced the
// first through `INSERT OR REPLACE` — data loss that reads as "only one PR
// corroborates this". V47 keys on the total `evidence_key` instead.
test("two same-titled PRs on one decision BOTH survive replaceEvidence", () => {
  candidate("a", 0.5);
  markExtracted(
    fixture.db,
    "a",
    { statement: "s", rationale: null, alternatives: [], extractionSource: "llm" },
    6_000,
  );
  const ev = [
    {
      kind: "pr",
      entityId: "gh:pr:1",
      itemId: "item-pr-1",
      label: "Bump deps",
      url: "https://example.test/1",
      occurredAt: 7_000,
    },
    {
      kind: "pr",
      entityId: "gh:pr:2",
      itemId: "item-pr-2",
      label: "Bump deps",
      url: "https://example.test/2",
      occurredAt: 8_000,
    },
  ] as const;
  replaceEvidence(fixture.db, "a", ev);

  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.evidence).toHaveLength(2);
  expect(row?.evidence.map((e) => e.entityId).sort()).toEqual(["gh:pr:1", "gh:pr:2"]);
  // Re-running must still be idempotent, not additive.
  replaceEvidence(fixture.db, "a", ev);
  const [again] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(again?.evidence).toHaveLength(2);
});

test("evidenceKey prefers entity id, then item id, then the label", () => {
  const base = { kind: "pr", label: "Bump deps", url: null, occurredAt: null } as const;
  expect(evidenceKey({ ...base, entityId: "e1", itemId: "i1" })).toBe("entity:e1");
  expect(evidenceKey({ ...base, entityId: null, itemId: "i1" })).toBe("item:i1");
  expect(evidenceKey({ ...base, entityId: null, itemId: null })).toBe("label:Bump deps");
});

test("listDecisions filters by since and min confidence, newest first", () => {
  candidate("old", 0.5, 1_000);
  candidate("new", 0.5, 9_000);
  const f = { statement: "s", rationale: null, alternatives: [], extractionSource: "llm" } as const;
  markExtracted(fixture.db, "old", f, 6_000);
  markExtracted(fixture.db, "new", f, 6_000);
  setConfidence(fixture.db, "old", 0.9, false, 6_000, null);
  setConfidence(fixture.db, "new", 0.1, false, 6_000, null);

  expect(
    listDecisions(fixture.db, {
      sinceMs: 5_000,
      minConfidence: 0,
      limit: 10,
      mapping: BUILTIN_SOURCE_MAPPING,
    }).map((r) => r.id),
  ).toEqual(["new"]);
  expect(
    listDecisions(fixture.db, {
      sinceMs: 0,
      minConfidence: 0.5,
      limit: 10,
      mapping: BUILTIN_SOURCE_MAPPING,
    }).map((r) => r.id),
  ).toEqual(["old"]);
});

test("listDecisions never returns pending or vetoed rows", () => {
  candidate("p", 0.5);
  candidate("v", 0.5);
  markVetoed(fixture.db, "v", 6_000);
  expect(
    listDecisions(fixture.db, {
      sinceMs: 0,
      minConfidence: 0,
      limit: 10,
      mapping: BUILTIN_SOURCE_MAPPING,
    }),
  ).toHaveLength(0);
});

test("pass state round-trips", () => {
  writePassState(fixture.db, {
    watermarkMs: 42,
    watermarkId: "item-9",
    lastPassAt: 100,
    lastPassNew: 3,
    scannedItems: 7,
  });
  expect(readPassState(fixture.db)).toEqual({
    watermarkMs: 42,
    watermarkId: "item-9",
    lastPassAt: 100,
    lastPassNew: 3,
    scannedItems: 7,
  });
});

test("pass state defaults to a zero cursor before any pass", () => {
  expect(readPassState(fixture.db).watermarkMs).toBe(0);
  expect(readPassState(fixture.db).lastPassAt).toBeNull();
});
