import { expect, test } from "bun:test";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import { runDecisionPass } from "./decision-extract.ts";
import type { DecisionLlm } from "./decision-llm-adapter.ts";
import { countByStatus, listDecisions } from "./decision-store.ts";
import {
  OPTS,
  scriptedLlm,
  setupDecisionExtractTests,
} from "./testing/decision-extract.test-helpers.ts";

const fixture = setupDecisionExtractTests();
const { seed } = fixture;

test("a later pass with an LLM upgrades a snippet row to llm-sourced", async () => {
  seed("s1", "slack", "message", "thread", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });

  const llm = scriptedLlm(
    { billing: '{"is_decision":true,"statement":"Move billing to Postgres","rationale":"pool"}' },
    '{"is_decision":false}',
  );
  const summary = await runDecisionPass(fixture.db, { ...OPTS, nowMs: 20_000, llm });
  expect(summary.upgraded).toBe(1);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.extractionSource).toBe("llm");
});

// The review's point 4.1: upgrades get a reserve, not leftovers.
test("a snippet upgrade still happens when new candidates would fill the budget", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });

  for (let i = 0; i < 20; i++) {
    seed(`n${i}`, "slack", "message", "t", `We decided on thing ${i}.`, 6_000 + i);
  }
  const llm: DecisionLlm = {
    complete: async () => '{"is_decision":true,"statement":"x"}',
  };
  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    nowMs: 20_000,
    maxLlmCalls: 5,
    llm,
  });
  expect(summary.upgraded).toBeGreaterThan(0);
});

// A decision outlives its source item — only `--rebuild` clears stored rows, so
// a re-sync that drops the item leaves the record behind. Re-mining then finds
// nothing, and the stored cue is the last thing left to say.
test("a candidate whose source item vanished falls back to the stored cue text", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  // Discover the candidate without spending budget on extraction.
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false, maxLlmCalls: 0 });
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).pending).toBe(1);
  fixture.db.run("DELETE FROM item WHERE id = ?", ["s1"]);

  const summary = await runDecisionPass(fixture.db, { ...OPTS, nowMs: 20_000, useLlm: false });
  expect(summary.extracted).toBe(1);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.statement).toBe("We decided");
  // Confidence still scores, with the source authority degraded to unknown
  // (0.25*0.6 cue + 0.2*0.3 authority) rather than throwing on the missing row.
  expect(row?.confidence).toBeCloseTo(0.21, 5);
});

// `sentenceFor` re-mines the whole item and picks the hit whose content-derived
// id matches THIS row. Taking the first hit instead would give every candidate
// in a multi-decision thread the same statement.
test("each candidate re-mines its own sentence, not the first cue in the item", async () => {
  seed(
    "s1",
    "slack",
    "message",
    "t",
    "We decided to move billing to Postgres. We decided to keep Redis for sessions.",
    5_000,
  );
  const summary = await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  expect(summary.discovered).toBe(2);
  const statements = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  })
    .map((r) => r.statement)
    .sort();
  expect(statements).toEqual([
    "We decided to keep Redis for sessions.",
    "We decided to move billing to Postgres.",
  ]);
});

// The three non-upgrade outcomes of the UPGRADE queue. Each has its own
// counter convention, and only one of them may move `upgraded`.

test("an upgrade attempt with no model available counts noModel only, never upgraded", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });

  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    nowMs: 20_000,
    llm: { complete: async () => null },
  });
  expect(summary.upgraded).toBe(0); // the row is still snippet-sourced — not a real upgrade
  expect(summary.noModel).toBe(1);
  expect(summary.extracted).toBe(0); // the pending queue was empty; this was upgrade work
  expect(summary.failed).toBe(0);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.extractionSource).toBe("snippet");
});

test("a model that rejects a snippet row on upgrade vetoes it and drops it from the list", async () => {
  seed("s1", "slack", "message", "t", "We decided to grab lunch at noon.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  expect(
    listDecisions(fixture.db, {
      sinceMs: 0,
      minConfidence: 0,
      limit: 10,
      mapping: BUILTIN_SOURCE_MAPPING,
    }),
  ).toHaveLength(1);

  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    nowMs: 20_000,
    llm: scriptedLlm({}, '{"is_decision":false}'),
  });
  expect(summary.vetoed).toBe(1);
  expect(summary.upgraded).toBe(0);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).vetoed).toBe(1);
  expect(
    listDecisions(fixture.db, {
      sinceMs: 0,
      minConfidence: 0,
      limit: 10,
      mapping: BUILTIN_SOURCE_MAPPING,
    }),
  ).toHaveLength(0);
});

test("unparseable model output on upgrade counts as failed and keeps the snippet row", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });

  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    nowMs: 20_000,
    llm: { complete: async () => "not json at all" },
  });
  expect(summary.failed).toBe(1);
  expect(summary.upgraded).toBe(0);
  expect(summary.vetoed).toBe(0);
  // Garbage output is retryable, not a rejection: the row keeps its snippet
  // statement and stays eligible for a later upgrade.
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.extractionSource).toBe("snippet");
});

test("a later pass with a working LLM upgrades rows that previously had no model available", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  const noModelLlm: DecisionLlm = { complete: async () => null };
  await runDecisionPass(fixture.db, { ...OPTS, llm: noModelLlm });

  const llm = scriptedLlm(
    { billing: '{"is_decision":true,"statement":"Move billing to Postgres","rationale":"pool"}' },
    '{"is_decision":false}',
  );
  const summary = await runDecisionPass(fixture.db, { ...OPTS, nowMs: 20_000, llm });
  expect(summary.upgraded).toBe(1);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.extractionSource).toBe("llm");
});
