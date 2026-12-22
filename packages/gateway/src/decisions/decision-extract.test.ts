import { expect, test } from "bun:test";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import { rebuildDecisions, runDecisionPass } from "./decision-extract.ts";
import type { DecisionLlm } from "./decision-llm-adapter.ts";
import {
  countByStatus,
  insertAgentDecision,
  listDecisions,
  readPassState,
} from "./decision-store.ts";
import {
  OPTS,
  scriptedLlm,
  setupDecisionExtractTests,
} from "./testing/decision-extract.test-helpers.ts";

const fixture = setupDecisionExtractTests();
const { seed } = fixture;

test("discovers a cue, extracts it, and stores statement and rationale", async () => {
  seed("s1", "slack", "message", "thread", "We decided to move billing to Postgres.", 5_000);
  const llm = scriptedLlm(
    {
      billing:
        '{"is_decision":true,"statement":"Move billing to Postgres","rationale":"pool exhaustion","alternatives":["MySQL"]}',
    },
    '{"is_decision":false}',
  );
  const summary = await runDecisionPass(fixture.db, { ...OPTS, llm });
  expect(summary.discovered).toBe(1);
  expect(summary.extracted).toBe(1);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.statement).toBe("Move billing to Postgres");
  expect(row?.rationale).toBe("pool exhaustion");
});

test("a vetoed candidate is not re-asked on a second pass", async () => {
  seed("s1", "slack", "message", "thread", "We decided to grab lunch at noon.", 5_000);
  let calls = 0;
  const llm: DecisionLlm = {
    complete: async () => {
      calls++;
      return '{"is_decision":false}';
    },
  };
  await runDecisionPass(fixture.db, { ...OPTS, llm });
  expect(calls).toBe(1);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).vetoed).toBe(1);

  await runDecisionPass(fixture.db, { ...OPTS, nowMs: 20_000, llm });
  expect(calls).toBe(1);
});

test("the watermark advances even when extraction fails", async () => {
  seed("s1", "slack", "message", "thread", "We decided to ship it.", 5_000);
  const llm: DecisionLlm = { complete: async () => "unparseable" };
  await runDecisionPass(fixture.db, { ...OPTS, llm });
  expect(readPassState(fixture.db).watermarkMs).toBe(5_000);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).pending).toBe(1); // stays pending, retries later
});

test("with no LLM the pass still produces snippet-sourced rows", async () => {
  seed("s1", "slack", "message", "thread", "We decided to move billing to Postgres.", 5_000);
  const summary = await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  expect(summary.extracted).toBe(1);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.extractionSource).toBe("snippet");
});

// `use_llm = false` reported `0 no model`, so `--refresh` printed
// "12 extracted, 0 upgraded, 0 no model" — the exact reading (`the LLM ran`)
// the counter exists to prevent. Every row on this branch IS a no-model
// extraction.
test("use_llm = false counts every row as noModel, not just extracted", async () => {
  for (let i = 0; i < 3; i++) {
    seed(`s${i}`, "slack", "message", "t", `We decided on thing ${i}.`, 5_000 + i);
  }
  const summary = await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  expect(summary.extracted).toBe(3);
  expect(summary.noModel).toBe(3);
  expect(summary.upgraded).toBe(0);
  expect(summary.failed).toBe(0);
});

// The LLM branch normalises `maxLlmCalls` before it becomes a SQL LIMIT; the
// snippet branch passed it raw, so a non-finite value reached `LIMIT ?`.
test("use_llm = false normalises a non-finite maxLlmCalls instead of passing it to SQL", async () => {
  seed("s1", "slack", "message", "t", "We decided on a thing.", 5_000);
  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    useLlm: false,
    maxLlmCalls: Number.POSITIVE_INFINITY,
  });
  expect(summary.extracted).toBe(0);
  expect(summary.noModel).toBe(0);
});

// The review's point 3: weak cues must not consume the whole budget.
test("a heading candidate is extracted before a pool of weak ones", async () => {
  for (let i = 0; i < 5; i++) {
    seed(`w${i}`, "slack", "message", "t", `We'll use option ${i} for this.`, 1_000 + i);
  }
  seed("h1", "confluence", "page", "RFC", "Decision: adopt Postgres for billing.", 900);

  const seen: string[] = [];
  const llm: DecisionLlm = {
    complete: async (prompt: string) => {
      seen.push(prompt);
      return '{"is_decision":true,"statement":"x"}';
    },
  };
  await runDecisionPass(fixture.db, { ...OPTS, maxLlmCalls: 1, llm });
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain("adopt Postgres");
});

test("rebuildDecisions clears vetoes so a candidate is re-evaluated", async () => {
  seed("s1", "slack", "message", "t", "We decided to grab lunch.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, llm: scriptedLlm({}, '{"is_decision":false}') });
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).vetoed).toBe(1);

  const llm = scriptedLlm({}, '{"is_decision":true,"statement":"Lunch at noon"}');
  await rebuildDecisions(fixture.db, { ...OPTS, nowMs: 30_000, llm });
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).vetoed).toBe(0);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).extracted).toBe(1);
});

test("rebuildDecisions keeps an owner-accepted agent row through the full rebuild-and-pass", async () => {
  insertAgentDecision(fixture.db, {
    id: "capture:cap_1",
    captureId: "cap_1",
    sourceItemId: "nimbus:cap_1",
    statement: "Adopt WAL",
    rationale: null,
    alternatives: [],
    decidedAt: 1_000,
    evidence: [],
    nowMs: 2_000,
  });
  seed("s1", "slack", "message", "t", "We decided to grab lunch.", 5_000);
  const llm = scriptedLlm({}, '{"is_decision":true,"statement":"Lunch at noon"}');
  await rebuildDecisions(fixture.db, { ...OPTS, nowMs: 30_000, llm });
  const rows = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  const agent = rows.find((r) => r.id === "capture:cap_1");
  expect(agent?.extractionSource).toBe("agent");
  expect(agent?.confidence).toBe(1);
  expect(rows.length).toBeGreaterThan(1);
});

test("items outside the source allowlist are never scanned", async () => {
  seed("w1", "wiz", "issue", "finding", "We decided to accept this risk.", 5_000);
  const summary = await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  expect(summary.discovered).toBe(0);
});

// Fix-round-1 regression pair, mirroring glossary's
// "gives upgrades the whole budget when nothing is pending" /
// "gives pending the whole budget when no upgrades are outstanding".

test("maxLlmCalls: 1 with only an upgrade candidate outstanding still performs the upgrade", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });

  const llm = scriptedLlm(
    { billing: '{"is_decision":true,"statement":"Move billing to Postgres"}' },
    '{"is_decision":false}',
  );
  const summary = await runDecisionPass(fixture.db, {
    ...OPTS,
    nowMs: 20_000,
    maxLlmCalls: 1,
    llm,
  });
  expect(summary.upgraded).toBe(1);
});

test("maxLlmCalls: 5 with 20 pending and 1 upgrade candidate makes exactly 5 LLM calls", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });

  for (let i = 0; i < 20; i++) {
    seed(`n${i}`, "slack", "message", "t", `We decided on thing ${i}.`, 6_000 + i);
  }
  let calls = 0;
  const llm: DecisionLlm = {
    complete: async () => {
      calls++;
      return '{"is_decision":true,"statement":"x"}';
    },
  };
  await runDecisionPass(fixture.db, { ...OPTS, nowMs: 20_000, maxLlmCalls: 5, llm });
  expect(calls).toBe(5); // not 2 — no slot goes idle
});

test("maxLlmCalls: 5 with pending candidates and no upgrades sends all 5 slots to pending", async () => {
  for (let i = 0; i < 6; i++) {
    seed(`p${i}`, "slack", "message", "t", `We decided on thing ${i}.`, 1_000 + i);
  }
  let calls = 0;
  const llm: DecisionLlm = {
    complete: async () => {
      calls++;
      return '{"is_decision":true,"statement":"x"}';
    },
  };
  const summary = await runDecisionPass(fixture.db, { ...OPTS, maxLlmCalls: 5, llm });
  expect(calls).toBe(5);
  expect(summary.upgraded).toBe(0);
});

test("maxLlmCalls: 0 makes no LLM call and still returns a well-formed summary", async () => {
  seed("s1", "slack", "message", "t", "We decided to ship it.", 5_000);
  let calls = 0;
  const llm: DecisionLlm = {
    complete: async () => {
      calls++;
      return '{"is_decision":true,"statement":"x"}';
    },
  };
  const summary = await runDecisionPass(fixture.db, { ...OPTS, maxLlmCalls: 0, llm });
  expect(calls).toBe(0);
  expect(summary).toEqual({
    scanned: 1,
    discovered: 1,
    extracted: 0,
    vetoed: 0,
    upgraded: 0,
    failed: 0,
    noModel: 0,
    discoveryComplete: true,
  });
});

// The whole point of this fix: `[decisions].use_llm = true` with no model
// available at call time must NOT be treated as failure or veto — it falls
// back to the snippet path, same as `useLlm: false`, and is picked up again
// by the upgrade reserve once a real model answers.
test("a pass with an LLM that has no model available produces snippet rows, not failures or vetoes", async () => {
  seed("s1", "slack", "message", "t", "We decided to move billing to Postgres.", 5_000);
  const noModelLlm: DecisionLlm = { complete: async () => null };
  const summary = await runDecisionPass(fixture.db, { ...OPTS, llm: noModelLlm });
  expect(summary.extracted).toBe(1);
  expect(summary.noModel).toBe(1);
  expect(summary.failed).toBe(0);
  expect(summary.vetoed).toBe(0);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).vetoed).toBe(0);
  expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING).pending).toBe(0);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.extractionSource).toBe("snippet");
});

// Most connectors leave `body` NULL for short items; the title alone still
// carries a heading cue, and both the scan text and the re-mined sentence
// have to tolerate the missing body rather than stringify it as "null".
test("an item with no body is scanned and extracted from its title alone", async () => {
  fixture.db.run(
    `INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at, pinned)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 0)`,
    ["s1", "confluence", "page", "s1", "Decision: adopt Postgres for billing", 5_000, 5_000],
  );
  const summary = await runDecisionPass(fixture.db, { ...OPTS, useLlm: false });
  expect(summary.discovered).toBe(1);
  const [row] = listDecisions(fixture.db, {
    sinceMs: 0,
    minConfidence: 0,
    limit: 10,
    mapping: BUILTIN_SOURCE_MAPPING,
  });
  expect(row?.statement).toBe("Decision: adopt Postgres for billing.");
});
