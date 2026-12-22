import { expect, test } from "bun:test";
import { mergeLayerDocs, parseLayerDoc } from "../config/layered-merge.ts";
import {
  BUILTIN_SOURCE_MAPPING,
  resolveSourceMapping,
  type SourceMapping,
} from "../sources/source-mapping.ts";
import { loadDecisionCandidates, rebuildDecisions, runDecisionPass } from "./decision-extract.ts";
import type { DecisionLlm } from "./decision-llm-adapter.ts";
import {
  countByStatus,
  listDecisions,
  readPassState,
  selectPendingByPriority,
  selectSnippetUpgrades,
  upsertCandidate,
} from "./decision-store.ts";
import { OPTS, setupDecisionExtractTests } from "./testing/decision-extract.test-helpers.ts";

const fixture = setupDecisionExtractTests();
const { seed } = fixture;

// Regression: `writePassState` lived INSIDE the non-empty-delta branch, so a
// pass over an unchanged (or empty) index recorded nothing. `agents/decisions.ts`
// reads `lastPassAt` for its "the extraction pass has not run yet" gap note, so
// a user who ran `nimbus decisions --refresh` successfully was then advised to
// run `nimbus decisions --refresh`.
test("a pass over an EMPTY index still records last_pass_at", async () => {
  const summary = await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  expect(summary.scanned).toBe(0);
  expect(summary.discovered).toBe(0);
  expect(readPassState(fixture.db).lastPassAt).toBe(OPTS.nowMs);
});

test("a pass over an UNCHANGED index records last_pass_at without moving the watermark", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  const first = readPassState(fixture.db);
  expect(first.watermarkMs).toBe(5_000);
  expect(first.scannedItems).toBe(1);

  // Second pass: same index, nothing new to scan.
  const summary = await runDecisionPass(fixture.db, { ...OPTS, nowMs: 20_000, useLlm: false });
  expect(summary.scanned).toBe(0);

  const second = readPassState(fixture.db);
  expect(second.lastPassAt).toBe(20_000);
  // The watermark and the running scanned total must NOT move on an empty
  // delta — a pass that read nothing has not read past anything.
  expect(second.watermarkMs).toBe(first.watermarkMs);
  expect(second.watermarkId).toBe(first.watermarkId);
  expect(second.scannedItems).toBe(first.scannedItems);
  expect(second.lastPassNew).toBe(0);
});

// Regression: `discoverPhase` called `scanDelta` ONCE, capped at
// SCAN_BATCH_LIMIT. `rebuildDecisions` clears the watermark and runs a single
// pass, so an index with more than one batch of source items had only its
// oldest batch rebuilt — and the summary reported success. Discovery drains now.
test("discovery drains past a single batch instead of truncating", async () => {
  for (let i = 0; i < 7; i++) {
    seed(`s${i}`, "slack", "message", "t", `We decided on thing ${String(i)}.`, 5_000 + i);
  }
  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    useLlm: false,
    maxLlmCalls: 0,
    scanBatchLimit: 2,
  });
  expect(summary.scanned).toBe(7);
  expect(summary.discovered).toBe(7);
  expect(summary.discoveryComplete).toBe(true);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).total).toBe(7);
  expect(readPassState(fixture.db).watermarkId).toBe("s6");
  expect(readPassState(fixture.db).scannedItems).toBe(7);
});

test("--rebuild re-discovers every item, not just the first batch", async () => {
  for (let i = 0; i < 5; i++) {
    seed(`s${i}`, "slack", "message", "t", `We decided on thing ${String(i)}.`, 5_000 + i);
  }
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false, maxLlmCalls: 0, scanBatchLimit: 2 });

  const summary = await rebuildDecisions(fixture.db, {
    ...OPTS,
    nowMs: 20_000,
    useLlm: false,
    maxLlmCalls: 0,
    scanBatchLimit: 2,
  });
  expect(summary.discovered).toBe(5);
  expect(summary.discoveryComplete).toBe(true);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).total).toBe(5);
});

// The safety bound must be honest, not silently treated as completion: a capped
// scan reporting success is the very shape this fix exists to remove.
test("hitting the discovery batch bound reports discoveryComplete false and resumes next pass", async () => {
  for (let i = 0; i < 7; i++) {
    seed(`s${i}`, "slack", "message", "t", `We decided on thing ${String(i)}.`, 5_000 + i);
  }
  const capped = await runDecisionPass(fixture.db, {
    ...OPTS,
    useLlm: false,
    maxLlmCalls: 0,
    scanBatchLimit: 2,
    maxDiscoveryBatches: 2,
  });
  expect(capped.scanned).toBe(4);
  expect(capped.discoveryComplete).toBe(false);
  expect(readPassState(fixture.db).watermarkId).toBe("s3");

  // No work is LOST — the next pass resumes from the persisted watermark.
  const rest = await runDecisionPass(fixture.db, {
    ...OPTS,
    nowMs: 20_000,
    useLlm: false,
    maxLlmCalls: 0,
    scanBatchLimit: 2,
  });
  expect(rest.scanned).toBe(3);
  expect(rest.discoveryComplete).toBe(true);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).total).toBe(7);
});

test("a non-finite scanBatchLimit falls back to the default instead of reaching SQL", async () => {
  seed("s1", "slack", "message", "t", "We decided on a thing.", 5_000);
  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    useLlm: false,
    maxLlmCalls: 0,
    scanBatchLimit: Number.NaN,
    maxDiscoveryBatches: 0,
  });
  expect(summary.scanned).toBe(1);
  expect(summary.discoveryComplete).toBe(true);
});

function ownerMapping(body: string): SourceMapping {
  const doc = parseLayerDoc(
    { kind: "base", id: "base", path: "/virtual/base.toml" },
    `[sources]\n${body}\n`,
  );
  return resolveSourceMapping({ doc: mergeLayerDocs([doc]) });
}

const NO_SLACK = ownerMapping('exclude = ["slack:message"]');

test("exclude stops mining and model calls", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  // A Slack candidate queued before the exclude.
  upsertCandidate(fixture.db, {
    id: "queued",
    sourceItemId: "s1",
    cueTier: "explicit",
    cueText: "we decided",
    priority: 0.9,
    decidedAt: 5_000,
    nowMs: 1_000,
  });
  seed("s2", "slack", "message", "t", "We decided to retire the queue.", 6_000);
  let calls = 0;
  const llm: DecisionLlm = {
    complete: async () => {
      calls++;
      return '{"is_decision":true,"statement":"x"}';
    },
  };
  const summary = await runDecisionPass(fixture.db, { ...OPTS, mapping: NO_SLACK, llm });
  expect(summary.discovered).toBe(0);
  expect(calls).toBe(0);
  expect(selectPendingByPriority(fixture.db, 10, 100_000, NO_SLACK)).toEqual([]);
  const row = fixture.db.query("SELECT status FROM decision_record WHERE id = 'queued'").get() as {
    status: string;
  } | null;
  expect(row?.status).toBe("pending");
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).total).toBe(1);
  // Re-included: the queued row is selected again.
  expect(
    selectPendingByPriority(fixture.db, 10, 100_000, BUILTIN_SOURCE_MAPPING).map((r) => r.id),
  ).toEqual(["queued"]);
});

test("a pending row whose source item is gone still reaches the queue", () => {
  upsertCandidate(fixture.db, {
    id: "orphan",
    sourceItemId: "gone",
    cueTier: "explicit",
    cueText: "we decided",
    priority: 0.5,
    decidedAt: 5_000,
    nowMs: 1_000,
  });
  expect(selectPendingByPriority(fixture.db, 10, 100_000, NO_SLACK).map((r) => r.id)).toEqual([
    "orphan",
  ]);
});

test("exclude stops snippet upgrades", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.extractionSource).toBe("snippet");
  expect(selectSnippetUpgrades(fixture.db, 10, NO_SLACK)).toEqual([]);
  expect(selectSnippetUpgrades(fixture.db, 10, BUILTIN_SOURCE_MAPPING).map((r) => r.id)).toEqual([
    row?.id ?? "missing",
  ]);
});

test("re-kind changes authority for new scores", async () => {
  seed("j1", "jira", "issue", "t", "We decided to move billing to Postgres.", 5_000);
  const asDoc = ownerMapping('map = ["jira:issue=doc"]');
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false, mapping: asDoc });
  const row = fixture.db.query("SELECT scored_kind, confidence FROM decision_record").get() as {
    scored_kind: string | null;
    confidence: number;
  };
  expect(row.scored_kind).toBe("doc");
  // explicit cue 0.25*0.6 + doc authority 0.2*1; no corroboration, no rationale/alternatives.
  expect(row.confidence).toBeCloseTo(0.35, 10);
});

test("a built-in score stores its kind beside the confidence", async () => {
  seed("j1", "jira", "issue", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  const row = fixture.db.query("SELECT scored_kind, confidence FROM decision_record").get() as {
    scored_kind: string | null;
    confidence: number;
  };
  expect(row.scored_kind).toBe("ticket");
  expect(row.confidence).toBeCloseTo(0.27, 10);
});

test("rebuild clears catch-up cursors", async () => {
  fixture.db.run(
    "INSERT INTO source_catchup_state (pass, service_type, watermark_ms, watermark_id, done) VALUES ('decisions', 'readwise:highlight', 4242, 'mid', 0)",
  );
  await rebuildDecisions(fixture.db, { ...OPTS, useLlm: false });
  const rows = fixture.db
    .query(
      "SELECT service_type, watermark_ms FROM source_catchup_state WHERE pass = 'decisions' AND watermark_ms = 4242",
    )
    .all();
  expect(rows).toEqual([]);
  const stale = fixture.db
    .query("SELECT 1 FROM source_catchup_state WHERE service_type = 'readwise:highlight'")
    .get();
  expect(stale).toBeNull(); // not effective under the built-in mapping, so not re-inserted
});

test("the candidate count follows a given mapping", () => {
  seed("s1", "slack", "message", "t", "We decided to ship it.", 5_000);
  expect(
    loadDecisionCandidates(fixture.db, { sinceMs: 0, mapping: BUILTIN_SOURCE_MAPPING }).total,
  ).toBe(1);
  expect(loadDecisionCandidates(fixture.db, { sinceMs: 0, mapping: NO_SLACK }).total).toBe(0);
});
