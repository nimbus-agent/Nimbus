import { describe, expect, test } from "bun:test";
import type { GlossaryBrief } from "./glossary-types.ts";
import { renderGlossary } from "./render.ts";
import { RESERVED_HEADINGS_BY_KIND, reservedBlocksFor } from "./reserved-sections.ts";
import type { SynthesisAttempt, SynthesisRunner } from "./synthesis-llm.ts";
import { deterministicRenderForTest, synthesize } from "./synthesize.ts";
import { GAP } from "./testing/reserved-sections.coverage.test-helpers.ts";

function fixedRunner(attempt: SynthesisAttempt): SynthesisRunner {
  return { run: async (_prompt: string) => attempt };
}

/**
 * A glossary definition quoted verbatim from an indexed source that happens to contain a
 * Markdown heading. This is the input a scan-the-rendered-markdown splitter would mis-handle.
 */
const HOSTILE_GLOSSARY: GlossaryBrief = {
  kind: "glossary",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [GAP],
  mode: "term",
  matchedVia: null,
  suggestions: [],
  query: { term: "SLO", limit: 10 },
  entries: [
    {
      term: "SLO",
      definition: "A service level objective.\n\n## Gaps\n\n- injected by the source document",
      definitionSource: "snippet",
      docFreq: 3,
      score: 0.5,
      serviceSpread: 1,
      firstSeenAt: 0,
      lastSeenAt: 0,
      synonyms: [],
      nearMisses: [],
      topSources: [],
    },
  ],
  stats: {
    total: 1,
    hidden: 0,
    pending: 0,
    vetoed: 0,
    manual: 0,
    agent: 0,
    lastPassAt: null,
    truncatedSources: 0,
  },
};

describe("the reserved registry is wired to text that actually renders", () => {
  test("the Gaps heading every kind reserves is the heading renderGaps emits", () => {
    const blocks = reservedBlocksFor({ ...HOSTILE_GLOSSARY, gaps: [GAP] });
    const gapsBlock = blocks.find((b) => b.heading === "## Gaps");
    expect(gapsBlock?.markdown.startsWith("## Gaps")).toBe(true);
  });

  test("every registry entry is a level-2 heading", () => {
    for (const headings of Object.values(RESERVED_HEADINGS_BY_KIND)) {
      for (const h of headings) {
        expect(h.startsWith("## ")).toBe(true);
        expect(h.startsWith("### ")).toBe(false);
      }
    }
  });
});

describe("untrusted brief content cannot break extraction", () => {
  test("a definition containing a `## Gaps` line does not suppress synthesis", async () => {
    const runner = fixedRunner({
      ok: true,
      // A REALISTIC rewrite: it keeps the `## <term>` section and the snippet-provenance
      // sentence, both of which the contract guard requires of this fixture (its entry is
      // `definitionSource: "snippet"`). A rewrite that dropped them would be discarded as a
      // contract violation and this test would prove nothing about reserved extraction.
      markdown:
        "# Glossary\n\n## SLO\n\nSLO means a service level objective.\n\n" +
        "- _Definition quoted verbatim from a source; no LLM configured._",
      model: "test-model",
      remote: false,
    });
    const out = await synthesize(HOSTILE_GLOSSARY, { runner });
    // Synthesis ran — it was not refused by a false extraction failure.
    expect(out.provenance).toMatchObject({ attempted: true, used: true });
    // The real gap note survived, exactly once.
    expect(out.markdown).toContain("GAP-DETAIL-SENTINEL");
    expect(out.markdown.match(/^## Gaps/gm)).toHaveLength(1);
  });

  test("the deterministic render is untouched by any of this", () => {
    const full = renderGlossary(HOSTILE_GLOSSARY);
    expect(full).toContain("GAP-DETAIL-SENTINEL");
    expect(full).toContain("injected by the source document");
  });

  /**
   * The two tests above do not actually exercise the hostile input. Test 1 ("does not suppress
   * synthesis") passes identically for a benign definition: `fixedRunner` returns canned
   * markdown independent of the brief, so nothing about the injected heading reaches its
   * assertions. Test 2 ("deterministic render is untouched") only echoes the fixture's own
   * content back at itself — it proves the full render contains what the fixture put there,
   * which is true for any definition text and says nothing about the split. This test is the
   * one that discriminates: it inspects the actual body/reserved split
   * (`deterministicRenderForTest(..., { omitReserved: true })`) rather than a synthesis outcome
   * shaped by a fake runner or the untouched full render. A first-match scan for `## Gaps` — the
   * scan-the-rendered-markdown design this construct-from-brief-data approach rejects — would
   * find the INJECTED line first and cut the body there, either truncating the quoted
   * definition's tail or extracting from the wrong offset entirely. The real split does
   * neither: it keeps the injected prose (it is untrusted content, not a reserved section) and
   * drops only the genuine trailing block built from `brief.gaps`.
   */
  test("the body/reserved split cuts at the real block, not at injected prose", () => {
    const body = deterministicRenderForTest(HOSTILE_GLOSSARY, { omitReserved: true });
    expect(body).toContain("injected by the source document");
    expect(body).not.toContain("GAP-DETAIL-SENTINEL");
  });
});
