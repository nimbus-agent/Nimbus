import { mock } from "bun:test";
import type { ExpertBrief } from "../findings.ts";
import type { NegotiateBrief } from "../negotiate-types.ts";
import type { SynthesisAttempt, SynthesisRunner } from "../synthesis-llm.ts";

/** A `SynthesisRunner` whose `run()` always resolves to `attempt`, regardless of the prompt. */
export function fixedRunner(attempt: SynthesisAttempt): SynthesisRunner {
  return { run: mock(async (_prompt: string) => attempt) };
}

/** A `SynthesisRunner` that records every prompt it is called with. */
export function capturingRunner(attempt: SynthesisAttempt, seenPrompts: string[]): SynthesisRunner {
  return {
    run: mock(async (prompt: string) => {
      seenPrompts.push(prompt);
      return attempt;
    }),
  };
}

export function okAttempt(
  markdown: string,
  model = "test-model",
  remote = false,
): SynthesisAttempt {
  return { ok: true, markdown, model, remote };
}

export const EXPERT_FIXTURE: ExpertBrief = {
  kind: "expert",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [],
  query: { topicOrFile: "src/x.ts" },
  ranked: [],
};

// ALL SEVEN nullable lanes null (negotiate-types.ts:103-109) — a fixture covering fewer would
// leave lanes unguarded with every test green. Unlike brief-contract.test.ts's minimal cast
// fixture, this one must be a FULLY VALID NegotiateBrief: synthesize() always calls the
// deterministic renderer first (to have a footered fallback ready), and renderNegotiate reads
// every field below.
export function twoNullLaneBrief(): NegotiateBrief {
  return {
    kind: "negotiate",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 0,
    gaps: [],
    query: { sinceMs: 1_000 },
    subject: { personId: "p-1", source: "git", displayName: "Ann", isOther: false },
    sources: {
      personalDocsConfigured: false,
      personalDocsRecognised: [],
      personalDocsUnrecognised: [],
      personalDocsConfigKey: "negotiate.personal_sources",
    },
    unavailableEvidence: [],
    authoredPrs: null,
    reviewedPrs: null,
    incidents: null,
    tickets: null,
    ownership: null,
    decisions: null,
    writing: null,
  };
}

/**
 * The window clause `renderNegotiate` puts above the first `##`, for `twoNullLaneBrief`'s
 * `sinceMs: 1_000` / `generatedAt: 0`. A compliant rewrite must keep it: it qualifies every
 * count in the brief, so the contract requires it unconditionally (invariant I31, PR 2).
 */
const WINDOW_LINE_COMPLIANT =
  "_window: last 1000ms — items authored by the subject that were ACTIVE in this window; the " +
  "index records last-modified, not created. Two lanes sit outside it: decisions windows on " +
  "its recorded decision date, and ownership is not windowed at all (it is an all-time " +
  "snapshot) · generated 1970-01-01T00:00:00.000Z_";

export const ALL_SEVEN_COMPLIANT = [
  WINDOW_LINE_COMPLIANT,
  ...[
    "## PRs authored",
    "## PRs reviewed",
    "## Incidents",
    "## Tickets",
    "## Ownership",
    "## Decisions",
    "## Writing",
  ].map((h) => `${h}\n\n_could not be computed_`),
].join("\n\n");
