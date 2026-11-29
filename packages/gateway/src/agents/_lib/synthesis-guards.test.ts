import { describe, expect, test } from "bun:test";
import type { DecisionsBrief, DecisionsEntry } from "./decisions-types.ts";
import type { GlossaryBrief, GlossaryEntry } from "./glossary-types.ts";
import { hasRewritableProse, unchangedFromDeterministic } from "./synthesis-guards.ts";
import type { SynthesisAttempt, SynthesisRunner } from "./synthesis-llm.ts";
import { deterministicRenderForTest, synthesize } from "./synthesize.ts";

describe("hasRewritableProse", () => {
  test("headings, blanks and whole-line italic notes are chrome, not prose", () => {
    expect(hasRewritableProse("# Glossary\n\n_generated in 0.0 s_\n")).toBe(false);
    expect(hasRewritableProse("## Decisions · 90d · 0 found\n\n_No decisions found._")).toBe(false);
    expect(hasRewritableProse("")).toBe(false);
  });

  test("any line of real text keeps the model call", () => {
    expect(hasRewritableProse("# Expert\n\n- **Ann** (high - 1 evidence row)\n")).toBe(true);
    // Italic INSIDE a line is still prose.
    expect(hasRewritableProse("# X\n\nsome _emphasised_ words\n")).toBe(true);
  });
});

describe("unchangedFromDeterministic", () => {
  test("ignores whitespace, blank lines and italic notes; sees a changed word", () => {
    const det = "# A\n\n- one\n- two\n\n_generated in 1.0 s_\n";
    expect(unchangedFromDeterministic(det, "# A\n- one\n-   two\n")).toBe(true);
    expect(unchangedFromDeterministic(det, "# A\n\n- one\n- three\n")).toBe(false);
  });
});

const runner = (attempt: SynthesisAttempt, prompts: string[] = []): SynthesisRunner => ({
  run: async (p) => {
    prompts.push(p);
    return attempt;
  },
});

const ok = (markdown: string): SynthesisAttempt => ({
  ok: true,
  markdown,
  model: "qwen3:14b",
  remote: false,
});

function decision(over: Partial<DecisionsEntry> = {}): DecisionsEntry {
  return {
    id: "d1",
    statement: "Keep the 8s retry ceiling and add a circuit breaker.",
    confidence: 0.31,
    decidedAt: 1_700_000_000_000,
    hasAdr: false,
    rationale: null,
    alternatives: [],
    evidence: [],
    explain: [],
    extractionSource: "snippet",
    ...over,
  } as unknown as DecisionsEntry;
}

function decisionsBrief(entries: DecisionsEntry[]): DecisionsBrief {
  return {
    kind: "decisions",
    agentVersion: 1,
    generatedAt: 1_700_000_000_000 + 90 * 86_400_000,
    latencyMs: 5,
    gaps: [],
    query: { sinceMs: 1_700_000_000_000, service: null, minConfidence: 0.3, explain: false },
    entries,
    stats: { total: 0, pending: 0, extracted: 0, vetoed: 0 },
  } as unknown as DecisionsBrief;
}

describe("BUG-08: a synthesis stamp is never put on text the model did not write", () => {
  test("an empty decisions brief does not prompt the model and carries no 'Synthesized by' stamp", async () => {
    const prompts: string[] = [];
    const out = await synthesize(decisionsBrief([]), {
      runner: runner(ok("## Decisions\n\nNo decisions at all."), prompts),
    });
    expect(prompts).toEqual([]);
    expect(out.provenance).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
    expect(out.markdown).not.toContain("Synthesized by");
    expect(out.markdown).toContain("No decisions found.");
    expect(out.markdown).toContain("no prose to rewrite");
  });

  test("a model that echoes the deterministic brief back is discarded as unchanged, not stamped", async () => {
    const brief = decisionsBrief([decision()]);
    const echoed = deterministicRenderForTest(brief);
    const out = await synthesize(brief, { runner: runner(ok(echoed)) });
    expect(out.provenance).toEqual({ attempted: true, used: false, reason: "unchanged" });
    expect(out.markdown).not.toContain("Synthesized by");
    expect(out.markdown).toContain("the model returned the brief unchanged");
    // The reader still gets the full deterministic brief.
    expect(out.markdown).toContain("Keep the 8s retry ceiling");
  });

  test("a genuine rewrite is still used and stamped", async () => {
    const brief = decisionsBrief([decision()]);
    const out = await synthesize(brief, {
      runner: runner(ok("## Decisions\n\nOne decision: keep the retry ceiling and add a breaker.")),
    });
    expect(out.provenance).toMatchObject({ attempted: true, used: true, model: "qwen3:14b" });
    expect(out.markdown).toContain("_Synthesized by qwen3:14b (local)._");
  });
});

function glossaryEntry(term: string): GlossaryEntry {
  return {
    term,
    definition: `${term} is a defined thing.`,
    definitionSource: "llm",
    docFreq: 4,
    serviceSpread: 2,
    firstSeenAt: 1_700_000_000_000,
    lastSeenAt: 1_700_500_000_000,
    topSources: [],
    synonyms: [],
    nearMisses: [],
    score: 0.9,
  };
}

describe("BUG-07: glossary list mode is never given to a model", () => {
  test("the terms table appears once, from the reserved block, and the model is not prompted", async () => {
    const brief = {
      kind: "glossary",
      agentVersion: 1,
      generatedAt: 1_700_000_000_000,
      latencyMs: 12,
      gaps: [],
      query: { term: null, limit: 15 },
      mode: "list",
      entries: [glossaryEntry("nimbus"), glossaryEntry("whyPeek")],
      matchedVia: null,
      suggestions: [],
    } as unknown as GlossaryBrief;
    const prompts: string[] = [];
    const out = await synthesize(brief, {
      runner: runner(ok("# Glossary\n\n## nimbus\n\n## whyPeek\n"), prompts),
    });
    expect(prompts).toEqual([]);
    expect(out.provenance).toEqual({ attempted: false, reason: "nothing_to_rewrite" });
    expect(out.markdown.match(/## Terms/g)).toHaveLength(1);
    expect(out.markdown).not.toMatch(/^## nimbus$/m);
    expect(out.markdown).not.toContain("Synthesized by");
  });
});
