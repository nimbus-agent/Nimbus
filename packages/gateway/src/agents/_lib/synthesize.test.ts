import { describe, expect, test } from "bun:test";
import type {
  CatchupBrief,
  ConflictBrief,
  HuddleBrief,
  ImpactBrief,
  JanitorBrief,
  PreflightBrief,
} from "./findings.ts";
import type { OwnershipBrief } from "./ownership-types.ts";
import type { SynthesisRunner } from "./synthesis-llm.ts";
import { synthesize } from "./synthesize.test-helpers.ts";
import {
  capturingRunner,
  EXPERT_FIXTURE,
  fixedRunner,
  okAttempt,
} from "./testing/synthesize-setup.test-helpers.ts";

const IMPACT_FIXTURE: ImpactBrief = {
  kind: "impact",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { fileOrPrUrl: "src/x.ts" },
  startEntityId: null,
  affected: [],
};

describe("synthesize(ExpertBrief)", () => {
  test("falls back to deterministic render when no runner provided", async () => {
    const out = await synthesize(EXPERT_FIXTURE);
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.markdown).toContain("_no people matched_");
    expect(out.provenance).toEqual({ attempted: false, reason: "disabled" });
  });

  test("falls back to deterministic render when no provider is eligible", async () => {
    const runner = fixedRunner({ ok: false, reason: "no_eligible_provider" });
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(out.provenance).toEqual({ attempted: false, reason: "no_eligible_provider" });
  });

  test("uses runner output when it passes the contract guard, and wraps payload before passing to the runner", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Markdown"), seenPrompt);
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toBe("# LLM-rewritten Markdown\n\n_Synthesized by test-model (local)._\n");
    expect(out.provenance).toEqual({
      attempted: true,
      used: true,
      model: "test-model",
      remote: false,
    });
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.expert">[^<]*"kind":"expert"[^<]*<\/tool_output>/,
    );
  });

  test("on timeout, falls back to deterministic render and does not propagate", async () => {
    const runner = fixedRunner({ ok: false, reason: "timeout" });
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.markdown).toContain("a synthesis was attempted and discarded");
    expect(out.markdown).toContain("the synthesis timed out");
    expect(out.provenance).toEqual({ attempted: true, used: false, reason: "timeout" });
  });

  test("on provider_error, falls back to deterministic render and carries detail", async () => {
    const runner = fixedRunner({ ok: false, reason: "provider_error", detail: "rate limited" });
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.markdown).toContain("a synthesis was attempted and discarded");
    expect(out.markdown).toContain("the provider returned an error");
    expect(out.provenance).toEqual({
      attempted: true,
      used: false,
      reason: "provider_error",
      detail: "rate limited",
    });
  });

  // A REJECTING runner, as opposed to one that returns `ok: false`. The production runner does
  // not catch every path — `buildSynthesisRunner` awaits `router.resolveForSynthesis(true)`
  // outside its own try — so a provider-registry or network fault during RESOLUTION arrives here
  // as a rejection. Before this was handled, the rejection escaped `synthesize()` and
  // `emitBriefWithSynthesis` emitted `briefError`: the reader got NO brief because an OPTIONAL
  // rewrite failed. Delete the try/catch around `opts.runner.run` and this test fails by throwing.
  test("a REJECTING runner degrades to the deterministic render, it does not propagate", async () => {
    const runner: SynthesisRunner = {
      run: () => Promise.reject(new Error("provider registry unreachable")),
    };
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.markdown).toContain("a synthesis was attempted and discarded");
    expect(out.markdown).toContain("the provider returned an error");
    expect(out.provenance).toEqual({
      attempted: true,
      used: false,
      reason: "provider_error",
      // Quoted because `redactedErrorDetail` routes through `redactAuditPayload`, which
      // JSON-encodes its input. Pinned as-is rather than trimmed, so this stays byte-identical
      // to what the runner's OWN failure branches put in `detail` — the point of sharing the
      // scrubber is that both paths render a failure the same way.
      detail: '"provider registry unreachable"',
    });
  });

  test("a rejecting runner's detail is REDACTED, not passed through raw", async () => {
    // `detail` travels to the reader on `briefReady`, so a provider error echoing a credential
    // must not reach it. Shares `redactedErrorDetail` with the runner's own failure branches
    // rather than re-scrubbing here, so the two can never drift apart.
    const runner: SynthesisRunner = {
      run: () => Promise.reject(new Error("401 from provider, key sk-abcdefghijklmnopqrstuvwx")),
    };
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.provenance).toMatchObject({
      attempted: true,
      used: false,
      reason: "provider_error",
    });
    const detail = (out.provenance as { detail?: string }).detail ?? "";
    expect(detail).not.toContain("sk-abcdefghijklmnopqrstuvwx");
  });

  test("on egress_append_failed, falls back to deterministic render and carries detail", async () => {
    const runner = fixedRunner({
      ok: false,
      reason: "egress_append_failed",
      detail: "database is locked",
    });
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.markdown).toContain("a synthesis was attempted and discarded");
    expect(out.markdown).toContain("the egress ledger could not be updated");
    expect(out.provenance).toEqual({
      attempted: true,
      used: false,
      reason: "egress_append_failed",
      detail: "database is locked",
    });
  });

  test("on an empty runner result, falls back to deterministic render (C1)", async () => {
    // { ok: true, markdown: "" } is a well-formed SynthesisAttempt — the runner did not error,
    // it answered with nothing usable. Without an explicit guard this reaches
    // contractViolations(brief, ""), which returns [] for a brief with no required phrases
    // (13 of 14 agent kinds), and the empty string would be ACCEPTED as the used synthesis —
    // replacing the entire deterministic finding set with just a footer.
    const runner = fixedRunner(okAttempt(""));
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.markdown).toContain("a synthesis was attempted and discarded");
    expect(out.markdown).toContain("the provider returned no usable text");
    expect(out.provenance).toEqual({ attempted: true, used: false, reason: "empty_result" });
  });

  test("a whitespace-only runner result is treated the same as empty (C1)", async () => {
    const runner = fixedRunner(okAttempt("   \n  \t \n"));
    const out = await synthesize(EXPERT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Expert: src/x.ts");
    expect(out.provenance).toEqual({ attempted: true, used: false, reason: "empty_result" });
  });
});

describe("synthesize(ImpactBrief)", () => {
  test("falls back to deterministic render when no runner provided", async () => {
    const out = await synthesize(IMPACT_FIXTURE);
    expect(out.markdown).toContain("# Impact: src/x.ts");
    expect(out.markdown).toContain("_no downstream impact resolved_");
  });

  test("falls back to deterministic render when no provider is eligible", async () => {
    const runner = fixedRunner({ ok: false, reason: "no_eligible_provider" });
    const out = await synthesize(IMPACT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Impact: src/x.ts");
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  test("on timeout, falls back to deterministic render", async () => {
    const runner = fixedRunner({ ok: false, reason: "timeout" });
    const out = await synthesize(IMPACT_FIXTURE, { runner });
    expect(out.markdown).toContain("# Impact: src/x.ts");
  });

  test("wraps ImpactBrief payload with correct tool name", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Impact Markdown"), seenPrompt);
    const out = await synthesize(IMPACT_FIXTURE, { runner });
    expect(out.markdown).toContain("# LLM-rewritten Impact Markdown");
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.impact">[^<]*"kind":"impact"[^<]*<\/tool_output>/,
    );
  });
});

const CATCHUP_FIXTURE: CatchupBrief = {
  kind: "catchup",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { sinceMs: 1_000 },
  selfPersonId: "p-1",
  involvement: {
    ownedServices: [],
    activeRepos: [],
    incidentServices: [],
    collaboratorPersonIds: [],
  },
  sections: [],
};

describe("synthesize(CatchupBrief)", () => {
  test("falls back to deterministic render when no runner provided", async () => {
    const out = await synthesize(CATCHUP_FIXTURE);
    expect(out.markdown).toContain("# Catchup");
    expect(out.markdown).toContain("_no activity in the requested window_");
  });

  test("falls back to deterministic render when no provider is eligible", async () => {
    const runner = fixedRunner({ ok: false, reason: "no_eligible_provider" });
    const out = await synthesize(CATCHUP_FIXTURE, { runner });
    expect(out.markdown).toContain("# Catchup");
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  test("on timeout, falls back to deterministic render", async () => {
    const runner = fixedRunner({ ok: false, reason: "timeout" });
    const out = await synthesize(CATCHUP_FIXTURE, { runner });
    expect(out.markdown).toContain("# Catchup");
  });

  test("wraps CatchupBrief payload with tool name agents.catchup (I11)", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Catchup Markdown"), seenPrompt);
    const out = await synthesize(CATCHUP_FIXTURE, { runner });
    expect(out.markdown).toContain("# LLM-rewritten Catchup Markdown");
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.catchup">[^<]*"kind":"catchup"[^<]*<\/tool_output>/,
    );
  });
});

const CONFLICT_FIXTURE: ConflictBrief = {
  kind: "conflict",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { file: "src/x.ts" },
  startEntityId: null,
  collisions: [],
};

describe("synthesize(ConflictBrief)", () => {
  test("wraps ConflictBrief payload with tool name agents.conflicts (I11)", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Conflict Markdown"), seenPrompt);
    const out = await synthesize(CONFLICT_FIXTURE, { runner });
    expect(out.markdown).toContain("# LLM-rewritten Conflict Markdown");
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.conflicts">[^<]*"kind":"conflict"[^<]*<\/tool_output>/,
    );
  });
});

const JANITOR_FIXTURE: JanitorBrief = {
  kind: "janitor",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { resourceRef: "i-12345", idleDays: 30 },
  idle: false,
  proposalSuppressed: false,
  cleanupAction: null,
  peersClear: 0,
  peersTouched: [],
};

describe("synthesize(JanitorBrief)", () => {
  test("wraps JanitorBrief payload with tool name agents.janitor (I11)", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Janitor Markdown"), seenPrompt);
    const out = await synthesize(JANITOR_FIXTURE, { runner });
    expect(out.markdown).toContain("# LLM-rewritten Janitor Markdown");
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.janitor">[^<]*"kind":"janitor"[^<]*<\/tool_output>/,
    );
  });
});

const PREFLIGHT_FIXTURE: PreflightBrief = {
  kind: "preflight",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { ref: "main", namespace: "default" },
  downstreams: [],
  anyFailed: false,
  anyIncomplete: false,
};

describe("synthesize(PreflightBrief)", () => {
  test("wraps PreflightBrief payload with tool name agents.preflight (I11)", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Preflight Markdown"), seenPrompt);
    const out = await synthesize(PREFLIGHT_FIXTURE, { runner });
    expect(out.markdown).toContain("# LLM-rewritten Preflight Markdown");
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.preflight">[^<]*"kind":"preflight"[^<]*<\/tool_output>/,
    );
  });
});

const HUDDLE_FIXTURE: HuddleBrief = {
  kind: "huddle",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { sinceMs: 1_000 },
  contributions: [],
};

describe("synthesize(HuddleBrief)", () => {
  test("wraps HuddleBrief payload with default tool name agents.huddle (I11)", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Huddle Markdown"), seenPrompt);
    const out = await synthesize(HUDDLE_FIXTURE, { runner });
    expect(out.markdown).toContain("# LLM-rewritten Huddle Markdown");
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.huddle">[^<]*"kind":"huddle"[^<]*<\/tool_output>/,
    );
  });
});

const OWNERSHIP_FIXTURE: OwnershipBrief = {
  kind: "ownership",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { path: null, service: null, itemUrl: null },
  target: null,
  parentDirectory: null,
  service: null,
  codeowners: null,
  coverage: {
    lastPassAt: null,
    lastDurationMs: 0,
    rootsTotal: 0,
    rootsCovered: 0,
    rootsWithRemote: 0,
    filesCovered: 0,
    filesExcluded: 0,
    servicesBound: 0,
    ownersEmitted: 0,
    entitiesReaped: 0,
  },
};

describe("synthesize(OwnershipBrief)", () => {
  // toolNameFor's ownership arm (`agents.ownership`) is reached only on the
  // runner path (synthesize.ownership.test.ts calls synthesize with no runner, which
  // never reaches toolNameFor). Without this test the arm could be deleted —
  // mislabelling the envelope as e.g. agents.huddle — and no test would fail.
  test("wraps OwnershipBrief payload with tool name agents.ownership (I11)", async () => {
    const seenPrompt: string[] = [];
    const runner = capturingRunner(okAttempt("# LLM-rewritten Ownership Markdown"), seenPrompt);
    const out = await synthesize(OWNERSHIP_FIXTURE, { runner });
    expect(out.markdown).toContain("# LLM-rewritten Ownership Markdown");
    expect(seenPrompt[0]).toMatch(
      /<tool_output service="nimbus" tool="agents\.ownership">[^<]*"kind":"ownership"[^<]*<\/tool_output>/,
    );
  });
});
