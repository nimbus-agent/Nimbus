import { expect, test } from "bun:test";
import { mergeLayerDocs, parseLayerDoc } from "../config/layered-merge.ts";
import { computeConfidence } from "../decisions/decision-confidence.ts";
import {
  markExtracted,
  setConfidence,
  upsertCandidate,
  writePassState,
} from "../decisions/decision-store.ts";
import { resolveSourceMapping, type SourceMapping } from "../sources/source-mapping.ts";
import { runDecisions } from "./decisions.ts";
import { ALL_TIME_MS, PASS_STATE, setupDecisionsTests } from "./testing/decisions.test-helpers.ts";

const fixture = setupDecisionsTests();
const { seedItem, ctx } = fixture;

function ownerMapping(body: string): SourceMapping {
  const doc = parseLayerDoc(
    { kind: "base", id: "base", path: "/virtual/base.toml" },
    `[sources]\n${body}\n`,
  );
  return resolveSourceMapping({ doc: mergeLayerDocs([doc]) });
}

/** One extracted row from `sourceItemId`, scored as `ticket`, with `scoredKind` stored. */
function scoredRow(id: string, sourceItemId: string, scoredKind: "ticket" | null): void {
  upsertCandidate(fixture.db, {
    id,
    sourceItemId,
    cueTier: "explicit",
    cueText: "we decided",
    priority: 0.5,
    decidedAt: 1_000,
    nowMs: 1_000,
  });
  markExtracted(
    fixture.db,
    id,
    {
      statement: `Decision ${id}`,
      rationale: "because",
      alternatives: [],
      extractionSource: "llm",
    },
    1_000,
  );
  const confidence = computeConfidence({
    tier: "explicit",
    serviceType: "jira:issue",
    scoredKind: "ticket",
    evidenceKinds: [],
    hasRationale: true,
    hasAlternatives: false,
  });
  setConfidence(fixture.db, id, confidence, false, 1_000, scoredKind);
}

const staleGap = (brief: { gaps: readonly { detail: string }[] }): string | undefined =>
  brief.gaps.find((g) => g.detail.includes("previous scale"))?.detail;

test("re-kind does not trip the stale-score check", async () => {
  seedItem("jira:J-1", "jira", "issue", null);
  scoredRow("kinded", "jira:J-1", "ticket");
  writePassState(fixture.db, PASS_STATE);
  const asDoc = ownerMapping('map = ["jira:issue=doc"]');
  const brief = await runDecisions(
    { sinceMs: ALL_TIME_MS, explain: true },
    { ...ctx(), mapping: asDoc },
  );
  expect(staleGap(brief)).toBeUndefined();
  // Explain scores authority under the SAME kind the stale check used: ticket, 0.2 * 0.6.
  const authority = brief.entries[0]?.explain.find((t) => t.term === "authority");
  expect(authority?.value).toBeCloseTo(0.12, 10);
});

test("a row with no scored kind keeps the recompute under the effective mapping", async () => {
  seedItem("jira:J-1", "jira", "issue", null);
  scoredRow("unkinded", "jira:J-1", null);
  writePassState(fixture.db, PASS_STATE);
  const builtin = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(staleGap(builtin)).toBeUndefined();
  const asDoc = ownerMapping('map = ["jira:issue=doc"]');
  const brief = await runDecisions({ sinceMs: ALL_TIME_MS }, { ...ctx(), mapping: asDoc });
  expect(staleGap(brief)).toStartWith("1 decision(s)");
});

test("an excluded type's decisions leave the brief and its counts", async () => {
  seedItem("slack:m1", "slack", "message", null);
  seedItem("jira:J-1", "jira", "issue", null);
  scoredRow("slack-d", "slack:m1", null);
  scoredRow("jira-d", "jira:J-1", "ticket");
  writePassState(fixture.db, PASS_STATE);
  const noSlack = ownerMapping('exclude = ["slack:message"]');
  const all = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(all.entries.map((e) => e.id).sort()).toEqual(["jira-d", "slack-d"]);
  const brief = await runDecisions({ sinceMs: ALL_TIME_MS }, { ...ctx(), mapping: noSlack });
  expect(brief.entries.map((e) => e.id)).toEqual(["jira-d"]);
  expect(brief.stats.extracted).toBe(1);
  expect(brief.stats.total).toBe(1);
});

test("--service ticket-key matching follows the effective mapping", async () => {
  seedItem("acme:T-1", "acme", "ticket", JSON.stringify({ key: "BILLING-7" }));
  seedItem("jira:J-1", "jira", "issue", JSON.stringify({ key: "BILLING-12" }));
  scoredRow("acme-d", "acme:T-1", null);
  scoredRow("jira-d", "jira:J-1", "ticket");
  writePassState(fixture.db, PASS_STATE);

  // Added ticket type: matches by key. Built-in mapping does not know it.
  const added = ownerMapping('map = ["acme:ticket=ticket"]');
  const withAcme = await runDecisions(
    { sinceMs: ALL_TIME_MS, service: "billing" },
    { ...ctx(), mapping: added },
  );
  expect(withAcme.entries.map((e) => e.id).sort()).toEqual(["acme-d", "jira-d"]);

  // Re-kinded away from ticket: a Jira item no longer matches by its key.
  const asDoc = ownerMapping('map = ["jira:issue=doc"]');
  const reKinded = await runDecisions(
    { sinceMs: ALL_TIME_MS, service: "billing" },
    { ...ctx(), mapping: asDoc },
  );
  expect(reKinded.entries.map((e) => e.id)).toEqual([]);
});
