import { expect, test } from "bun:test";
import { runDecisionPass } from "../decisions/decision-extract.ts";
import { upsertCandidate, writePassState } from "../decisions/decision-store.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import { runDecisions } from "./decisions.ts";
import { ALL_TIME_MS, PASS_STATE, setupDecisionsTests } from "./testing/decisions.test-helpers.ts";

const fixture = setupDecisionsTests();
const { extracted, seedItem, ctx } = fixture;

test("reports a gap when no pass has run", async () => {
  // Seed one item so the index is not empty — gap 1 (empty_index) and gap 2
  // (pass never ran) are mutually exclusive (else if), and this test targets
  // gap 2 specifically.
  fixture.db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ["seed:1", "jira", "issue", "seed:1", "seed item", 0, 0],
  );
  const brief = await runDecisions({}, ctx());
  expect(brief.gaps.some((g) => g.detail.includes("has not run"))).toBe(true);
});

// The user-visible half of the `last_pass_at` regression: a real pass over an
// index with nothing new to scan must clear this gap note. It previously did
// not, so a successful `nimbus decisions --refresh` was answered with
// "run `nimbus decisions --refresh`".
test("a completed pass that found nothing new clears the 'has not run yet' gap", async () => {
  // A `github:pr` is NOT a decision source (see DECISION_SOURCE_TYPES), so the
  // index is non-empty — which is what selects gap 2 over gap 1 — while the
  // pass's delta scan is genuinely EMPTY. That is exactly the shape that used
  // to leave `last_pass_at` null forever.
  fixture.db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ["seed:1", "github", "pr", "seed:1", "seed item", 0, 0],
  );
  const before = await runDecisions({}, ctx());
  expect(before.gaps.some((g) => g.detail.includes("has not run"))).toBe(true);

  // A pass with an empty delta: no candidates discovered, but it DID run.
  await runDecisionPass(fixture.db, {
    nowMs: 50_000,
    useLlm: false,
    maxLlmCalls: 0,
    retryCooldownMs: 0,
    mapping: BUILTIN_SOURCE_MAPPING,
  });

  const after = await runDecisions({}, ctx());
  expect(after.gaps.some((g) => g.detail.includes("has not run"))).toBe(false);
  expect(after.stats.lastPassAt).toBe(50_000);
});

test("reports the empty index only when also returning nothing", async () => {
  const brief = await runDecisions({}, ctx());
  expect(brief.gaps.some((g) => g.category === "empty_index")).toBe(true);
});

// Replaces the spec's former blanket "512-character cap" note: with every
// source in the window declared complete, the brief states nothing false by
// staying silent, and the honesty count itself reads zero.
test("reports zero truncated sources and no truncation gap when the window is all complete", async () => {
  upsertIndexedItem(fixture.db, {
    service: "slack",
    type: "message",
    externalId: "full-body-item",
    title: "t",
    body: "We decided to move billing to Postgres because the pool kept exhausting connections.",
    modifiedAt: 1_000,
    syncedAt: 1_000,
  });
  extracted("a", 1_000, 0.9);
  writePassState(fixture.db, {
    watermarkMs: 1_000,
    watermarkId: "z",
    lastPassAt: 1_000,
    lastPassNew: 1,
    scannedItems: 1,
  });
  const brief = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(brief.stats.truncatedSources).toBe(0);
  expect(brief.gaps.some((g) => g.detail.includes("truncated"))).toBe(false);
});

// The point of this feature: a vague global caveat replaced with a precise
// per-brief count — "1 of 2 source(s)", not "bodies are indexed to 512
// characters".
test("reports a precise truncated-source count instead of a blanket cap disclaimer", async () => {
  upsertIndexedItem(fixture.db, {
    service: "slack",
    type: "message",
    externalId: "complete-item",
    title: "t1",
    body: "We decided to move billing to Postgres because the pool kept exhausting connections.",
    modifiedAt: 1_000,
    syncedAt: 1_000,
  });
  upsertIndexedItem(fixture.db, {
    service: "slack",
    type: "message",
    externalId: "truncated-item",
    title: "t2",
    bodyPreview: "We decided to shard instead; alternatives were read replicas.",
    modifiedAt: 2_000,
    syncedAt: 2_000,
  });
  extracted("a", 1_000, 0.9);
  writePassState(fixture.db, {
    watermarkMs: 2_000,
    watermarkId: "z",
    lastPassAt: 1_000,
    lastPassNew: 1,
    scannedItems: 2,
  });
  const brief = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(brief.stats.truncatedSources).toBe(1);
  expect(brief.gaps.some((g) => g.detail.includes("1 of 2 source(s)"))).toBe(true);
  expect(brief.gaps.some((g) => g.detail.includes("512"))).toBe(false);
});

test("reports still-pending candidates as a gap, and stays silent when there are none", async () => {
  extracted("a", 1_000, 0.9);
  writePassState(fixture.db, { ...PASS_STATE, lastPassNew: 1, scannedItems: 1 });

  const clean = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(clean.gaps.some((g) => g.detail.includes("awaiting extraction"))).toBe(false);

  upsertCandidate(fixture.db, {
    id: "p1",
    sourceItemId: "item-p1",
    cueTier: "weak",
    cueText: "we'll use",
    priority: 0.1,
    decidedAt: 1_000,
    nowMs: 1_000,
  });
  const withPending = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(withPending.stats.pending).toBe(1);
  expect(
    withPending.gaps.some((g) => g.detail.includes("1 candidate(s) are still awaiting extraction")),
  ).toBe(true);
});

// The negative half of the empty-index note. Asserting only that it FIRES on an
// empty store cannot catch the self-contradiction it exists to prevent —
// "the local index is empty" printed above a list of decisions.
test("never claims an empty index while returning decisions", async () => {
  extracted("a", 1_000, 0.9);
  writePassState(fixture.db, { ...PASS_STATE, lastPassNew: 1, scannedItems: 1 });
  const brief = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(brief.entries).toHaveLength(1);
  expect(brief.gaps.some((g) => g.category === "empty_index")).toBe(false);
});

// Every gap note has to describe the brief the reader is holding. The snippet
// note was derived from the unfiltered rows while `entries` and the
// service-unmatched count were derived from the matched subset, so a `--service
// billing` brief could announce "1 decision(s) are verbatim snippets" about a
// Slack decision that was filtered out and never shown.
test("the snippet gap note counts only decisions the brief actually returns", async () => {
  seedItem("item-match", "jira", "issue", JSON.stringify({ key: "BILLING-12" }));
  seedItem("item-snippet", "slack", "message", null);
  extracted("match", 2_000, 0.9, "llm");
  extracted("snippet", 1_000, 0.9, "snippet");
  writePassState(fixture.db, { ...PASS_STATE, lastPassNew: 2, scannedItems: 2 });

  const scoped = await runDecisions({ sinceMs: ALL_TIME_MS, service: "billing" }, ctx());
  expect(scoped.entries.map((e) => e.id)).toEqual(["match"]);
  expect(scoped.gaps.some((g) => g.detail.includes("verbatim snippets"))).toBe(false);

  // The same store WITHOUT the filter still reports it — the note is scoped, not
  // deleted, so this pins the fix as a filter fix rather than a silencing.
  const unscoped = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(unscoped.gaps.some((g) => g.detail.includes("1 decision(s) are verbatim snippets"))).toBe(
    true,
  );
});
