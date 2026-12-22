import { expect, test } from "bun:test";
import { replaceEvidence, writePassState } from "../decisions/decision-store.ts";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";
import { emitDecisionsBrief, runDecisions } from "./decisions.ts";
import { ALL_TIME_MS, PASS_STATE, setupDecisionsTests } from "./testing/decisions.test-helpers.ts";

const fixture = setupDecisionsTests();
const { extracted, seedItem, ctx } = fixture;

/** Drives `emitDecisionsBrief` to its first notification and returns it. */
async function collectBrief(
  runner?: SynthesisRunner,
): Promise<{ method: string; params: unknown }> {
  const seen: Array<{ method: string; params: unknown }> = [];
  let settle: () => void = () => undefined;
  const emitted = new Promise<void>((res) => {
    settle = res;
  });
  await emitDecisionsBrief(
    { sinceMs: ALL_TIME_MS },
    {
      db: fixture.db,
      sessionId: "s1",
      mapping: BUILTIN_SOURCE_MAPPING,
      notify: (method: string, params: unknown) => {
        seen.push({ method, params });
        settle();
      },
      ...(runner === undefined ? {} : { runner }),
    },
  );
  await emitted;
  const first = seen[0];
  if (first === undefined) throw new Error("emitDecisionsBrief notified nothing");
  return first;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Byte-for-byte what `packages/cli/src/commands/decisions.ts` sends for
 * `--since 30d`: `parseDurationToMs("30d")`. The gateway cannot import CLI
 * source (IPC-only rule), so the seam is pinned from both sides — the CLI's
 * `parseDecisionsArgs` test asserts the same literal.
 */
const CLI_SINCE_30D_MS = 30 * 24 * 60 * 60 * 1000;

test("returns extracted decisions newest first", async () => {
  extracted("a", 1_000, 0.9);
  extracted("b", 9_000, 0.9);
  writePassState(fixture.db, {
    watermarkMs: 9_000,
    watermarkId: "z",
    lastPassAt: 1_000,
    lastPassNew: 2,
    scannedItems: 2,
  });
  const brief = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(brief.entries.map((e) => e.id)).toEqual(["b", "a"]);
});

test("filters by minConfidence", async () => {
  extracted("low", 1_000, 0.1);
  extracted("high", 2_000, 0.9);
  writePassState(fixture.db, {
    watermarkMs: 2_000,
    watermarkId: "z",
    lastPassAt: 1_000,
    lastPassNew: 2,
    scannedItems: 2,
  });
  const brief = await runDecisions({ sinceMs: ALL_TIME_MS, minConfidence: 0.5 }, ctx());
  expect(brief.entries.map((e) => e.id)).toEqual(["high"]);
});

test("includes the confidence breakdown only when explain is requested", async () => {
  extracted("a", 1_000, 0.9);
  writePassState(fixture.db, {
    watermarkMs: 1_000,
    watermarkId: "z",
    lastPassAt: 1_000,
    lastPassNew: 1,
    scannedItems: 1,
  });
  expect(
    (await runDecisions({ sinceMs: ALL_TIME_MS, explain: true }, ctx())).entries[0]?.explain.length,
  ).toBeGreaterThan(0);
  expect((await runDecisions({ sinceMs: ALL_TIME_MS }, ctx())).entries[0]?.explain).toEqual([]);
});

// The CLI↔agent seam, end to end. Every other test in this file pins one side
// of it; this one feeds the CLI's own `--since 30d` value through the agent and
// checks WHICH ROWS come back. Reading that duration as an absolute epoch
// cutoff (the shipped bug) filtered on `decided_at >= 2_592_000_000` — 1970 —
// so both fixtures returned and `--since` was inert.
test("--since is a duration: a 30d window excludes a 60-day-old decision and keeps a 10-day-old one", async () => {
  const now = Date.now();
  extracted("old", now - 60 * DAY_MS, 0.9);
  extracted("recent", now - 10 * DAY_MS, 0.9);
  writePassState(fixture.db, {
    watermarkMs: now,
    watermarkId: "z",
    lastPassAt: now,
    lastPassNew: 2,
    scannedItems: 2,
  });

  const brief = await runDecisions({ sinceMs: CLI_SINCE_30D_MS }, ctx());
  expect(brief.entries.map((e) => e.id)).toEqual(["recent"]);
});

test("the brief's window header reports the requested window, not a 1970-derived one", async () => {
  const brief = await runDecisions({ sinceMs: CLI_SINCE_30D_MS }, ctx());
  // `renderDecisions` prints `Math.round((generatedAt - query.sinceMs) / 86_400_000)`.
  expect(Math.round((brief.generatedAt - brief.query.sinceMs) / DAY_MS)).toBe(30);
});

test("an omitted --since defaults to a 90-day window", async () => {
  const brief = await runDecisions({}, ctx());
  expect(Math.round((brief.generatedAt - brief.query.sinceMs) / DAY_MS)).toBe(90);
});

// Finding 2: `[decisions].min_confidence` reaches the read path as the default
// floor, resolved by `ipc/agents-rpc.ts` from `nimbus.toml`.
test("the configured min_confidence is the default floor when the caller omits one", async () => {
  extracted("low", 1_000, 0.1);
  extracted("high", 2_000, 0.9);
  const brief = await runDecisions(
    { sinceMs: ALL_TIME_MS },
    { ...ctx(), defaultMinConfidence: 0.3 },
  );
  expect(brief.entries.map((e) => e.id)).toEqual(["high"]);
  expect(brief.query.minConfidence).toBe(0.3);
});

test("an explicit minConfidence overrides the configured default, including 0", async () => {
  extracted("low", 1_000, 0.1);
  extracted("high", 2_000, 0.9);
  const brief = await runDecisions(
    { sinceMs: ALL_TIME_MS, minConfidence: 0 },
    { ...ctx(), defaultMinConfidence: 0.3 },
  );
  expect(brief.entries.map((e) => e.id)).toEqual(["high", "low"]);
});

// --explain must resolve the score's inputs from the STORE, not restate the
// request: the authority term needs the source item's real `service:type` and
// the corroboration term needs the row's real evidence kinds. Both were only
// ever exercised with a missing item and zero evidence, where every term
// degrades to its fallback.
test("--explain resolves the real source authority and the evidence behind the score", async () => {
  seedItem("item-a", "notion", "page", null);
  extracted("a", 1_000, 0.9);
  replaceEvidence(fixture.db, "a", [
    {
      kind: "source",
      entityId: null,
      itemId: "item-a",
      label: "the page",
      url: null,
      occurredAt: 1_000,
    },
    {
      kind: "pr",
      entityId: "e-pr",
      itemId: "github:acme/billing#412",
      label: "Move billing to Postgres",
      url: null,
      occurredAt: 1_000,
    },
  ]);

  const brief = await runDecisions({ sinceMs: ALL_TIME_MS, explain: true }, ctx());
  const terms = brief.entries[0]?.explain ?? [];
  expect(terms.find((t) => t.term === "authority")?.detail).toBe("notion:page");
  // `source` is excluded from the corroboration term by construction — every
  // decision has one, so counting it would corroborate everything.
  expect(terms.find((t) => t.term === "corroboration")?.detail).toBe("pr");
});

// `--service` route 2: the ticket-key path, which exists because a repo-only
// filter silently drops process decisions. The rows it cannot place are counted
// and disclosed rather than dropped silently.
test("--service keeps ticket-key matches and discloses how many it could not place", async () => {
  seedItem("item-match", "jira", "issue", JSON.stringify({ key: "BILLING-12" }));
  seedItem("item-other", "slack", "message", null);
  extracted("match", 2_000, 0.9);
  extracted("other", 1_000, 0.9);
  writePassState(fixture.db, { ...PASS_STATE, lastPassNew: 2, scannedItems: 2 });

  const scoped = await runDecisions({ sinceMs: ALL_TIME_MS, service: "billing" }, ctx());
  expect(scoped.entries.map((e) => e.id)).toEqual(["match"]);
  expect(scoped.entries[0]?.matchedVia).toBe("ticket-key");
  expect(scoped.query.service).toBe("billing");
  expect(
    scoped.gaps.some((g) =>
      g.detail.includes("1 decision(s) match neither a repository nor a ticket project key"),
    ),
  ).toBe(true);

  // Without a filter nothing is unmatched, so the note must not appear and no
  // route is claimed for any entry.
  const unscoped = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(unscoped.entries.map((e) => e.matchedVia)).toEqual([null, null]);
  expect(unscoped.gaps.some((g) => g.detail.includes("match neither a repository"))).toBe(false);
});

test("emitDecisionsBrief renders deterministically alone and defers to a configured synthesizer", async () => {
  extracted("a", 1_000, 0.9);
  writePassState(fixture.db, { ...PASS_STATE, lastPassNew: 1, scannedItems: 1 });

  const plain = await collectBrief();
  expect(plain.method).toBe("decisions.briefReady");
  expect((plain.params as { brief: string }).brief).toContain("Rendered deterministically");

  const synth = await collectBrief({
    run: async () => ({
      ok: true,
      markdown: "# Synthesized decisions",
      model: "test-model",
      remote: false,
    }),
  });
  expect((synth.params as { brief: string }).brief).toContain("# Synthesized decisions");
  // The typed brief travels alongside the prose, so a client never has to
  // re-parse the Markdown.
  expect((synth.params as { findings: { kind: string } }).findings.kind).toBe("decisions");
});

// Finding 3: the 0.86 ceiling was claimed in the docs and the spec but emitted
// nowhere. Unconditional — unlike the truncated-source note above it, this one
// is not data-dependent, so it never has a silent-when-clean case.
test("no longer reports a confidence ceiling, because there is not one (F25)", async () => {
  // This asserted the note was on EVERY brief. The note said the ceiling existed because no
  // connector indexed changed-file paths — true when written, false since V55 — and the real
  // cause was two dead branches in `corroboration()` scoring against evidence nothing emits.
  // Removing them makes the ceiling 1.0, so the disclosure has nothing left to disclose.
  extracted("a", 1_000, 0.9);
  writePassState(fixture.db, {
    watermarkMs: 1_000,
    watermarkId: "z",
    lastPassAt: 1_000,
    lastPassNew: 1,
    scannedItems: 1,
  });
  const withRows = await runDecisions({ sinceMs: ALL_TIME_MS }, ctx());
  expect(withRows.gaps.some((g) => g.detail.includes("tops out"))).toBe(false);
  const empty = await runDecisions({}, ctx());
  expect(empty.gaps.some((g) => g.detail.includes("tops out"))).toBe(false);
});
