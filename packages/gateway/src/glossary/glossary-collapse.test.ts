import { describe, expect, test } from "bun:test";
import { collapseSeparatorVariants } from "./glossary-collapse.ts";
import type { GlossaryTerm } from "./glossary-types.ts";

function term(over: Partial<GlossaryTerm>): GlossaryTerm {
  return {
    termKey: "x",
    displayTerm: "x",
    status: "consolidated",
    definition: "d",
    definitionSource: "llm",
    definitionLocal: false,
    docFreq: 1,
    serviceSpread: 1,
    score: 0.5,
    form: "phrase",
    firstSeenAt: 1,
    lastSeenAt: 2,
    topSources: [],
    synonyms: [],
    nearMisses: [],
    consolidatedAt: 1,
    statsVerifiedAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe("collapseSeparatorVariants (BUG-07)", () => {
  test("quick-ask and Quick Ask become one row, the more common one, keeping the other as a synonym", () => {
    const out = collapseSeparatorVariants([
      term({ termKey: "quick ask", displayTerm: "Quick Ask", docFreq: 3 }),
      term({ termKey: "nimbus", displayTerm: "nimbus", docFreq: 9 }),
      term({ termKey: "quick-ask", displayTerm: "quick-ask", docFreq: 5 }),
    ]);
    expect(out.map((t) => t.termKey)).toEqual(["quick-ask", "nimbus"]);
    expect(out[0]?.synonyms).toEqual(["Quick Ask"]);
    expect(out[0]?.docFreq).toBe(5);
  });

  test("a manual term wins over a more frequent mined one", () => {
    const out = collapseSeparatorVariants([
      term({ termKey: "read-only", displayTerm: "read-only", docFreq: 9 }),
      term({
        termKey: "read only",
        displayTerm: "read only",
        definitionSource: "manual",
        docFreq: 1,
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.termKey).toBe("read only");
  });

  test("distinct terms and a lone row are untouched, order preserved", () => {
    const a = term({ termKey: "a" });
    const b = term({ termKey: "b" });
    expect(collapseSeparatorVariants([a, b])).toEqual([a, b]);
  });
});
