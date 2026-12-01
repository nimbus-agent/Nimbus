import { describe, expect, test } from "bun:test";
import { contractViolations, requiredPhrases } from "./brief-contract.ts";
import {
  AGENT_CAPTURE_ANCHOR,
  changelogDisclosures,
  glossaryProvenanceDisclosure,
  windowLabel,
} from "./brief-disclosures.ts";
import type { GlossaryBrief, GlossaryEntry } from "./glossary-types.ts";
import type { NegotiateBrief } from "./negotiate-types.ts";
import {
  renderGlossary,
  renderGlossaryTermsSection,
  renderNegotiate,
  renderWhy,
} from "./render.ts";
import type { WhyBrief } from "./why-types.ts";

const NO_AGENT = { excluded: 0, unmatched: 0 } as const;

/**
 * Drop every LINE containing `fragment`, and THROW if nothing was dropped.
 *
 * A mutation helper that silently no-ops builds a fixture that proves nothing: the
 * "rejects a dropped disclosure" test would run against unmodified canonical markdown,
 * pass because the disclosure is still there, and report a working guard either way.
 * This repo has shipped exactly that defect, so the helper fails loudly instead.
 */
function withoutLine(markdown: string, fragment: string): string {
  const out = markdown
    .split("\n")
    .filter((l) => !l.includes(fragment))
    .join("\n");
  if (out === markdown) throw new Error(`fixture dropped nothing containing "${fragment}"`);
  return out;
}

/**
 * EVERY lane non-null and every conditional disclosure triggered — `ownership.truncated`,
 * `incidents.unattributable > 0`, `decisions.unattributable`. A fixture with null lanes
 * would exercise only the "_could not be computed_" anchor that already had a guard and
 * leave all six new ones untested with the suite green.
 */
function populatedNegotiateBrief(): NegotiateBrief {
  const evidence = { refs: [], total: 0 } as const;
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
    authoredPrs: {
      count: 4,
      merged: 2,
      mergedCoverage: { covered: 4, total: 4 },
      evidence,
      stats: null,
      statsCoverage: { covered: 0, total: 0 },
    },
    reviewedPrs: { count: 2, approved: 1, changesRequested: 0, otherOrUnknown: 1, evidence },
    incidents: { resolved: 1, assigned: 0, unattributable: 3, errorIssuesAssigned: 0, evidence },
    tickets: { opened: 1, closedByAuthoredPr: 0, evidence, agentActions: NO_AGENT },
    ownership: {
      services: ["checkout"],
      directories: [],
      lastPassAt: null,
      truncated: true,
      unmappedIdentitiesInIndex: 0,
    },
    decisions: { authored: 2, unattributable: 1, evidence },
    writing: { docs: 1, notes: 0, messages: 0, evidence, agentActions: NO_AGENT },
  };
}

function glossaryEntry(overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    term: "CDR",
    definition: "A thing.",
    definitionSource: "manual",
    docFreq: 0,
    score: 0.5,
    serviceSpread: 0,
    firstSeenAt: 0,
    lastSeenAt: 0,
    topSources: [],
    synonyms: [],
    nearMisses: [],
    ...overrides,
  };
}

function glossaryBrief(entries: GlossaryEntry[]): GlossaryBrief {
  return {
    kind: "glossary",
    agentVersion: 1,
    generatedAt: 1_700_000_000_000,
    latencyMs: 800,
    gaps: [],
    query: { term: entries[0]?.term ?? null, limit: 10 },
    mode: "term",
    entries,
    matchedVia: null,
    suggestions: [],
    stats: {
      total: entries.length,
      hidden: 0,
      pending: 0,
      vetoed: 0,
      manual: 1,
      agent: 0,
      lastPassAt: null,
      truncatedSources: 0,
    },
  };
}

describe("negotiate interleaved disclosures", () => {
  // FIXTURE INTEGRITY, same role as brief-contract.test.ts's seven-lane assertion: if a
  // predicate stops firing, requiredPhrases silently returns fewer entries and every
  // "rejects" test below still passes while guarding nothing.
  test("derives one requirement per interleaved disclosure — all five", () => {
    expect(requiredPhrases(populatedNegotiateBrief())).toHaveLength(5);
  });

  test("the canonical render satisfies every requirement", () => {
    const brief = populatedNegotiateBrief();
    expect(contractViolations(brief, renderNegotiate(brief))).toEqual([]);
  });

  // One row per interleaved disclosure counted above: the clause, the fragment `withoutLine`
  // deletes it by, and the scope the resulting violation must name. Deleting any one of them
  // must produce exactly one violation — never zero (the guard is inert) and never two (a
  // deletion that took an unrelated disclosure with it).
  //
  // The window-clause row is the one that is not section-scoped. It is the clause every
  // headline count in the brief depends on: without it "4 PR(s)" reads as "4 authored this
  // quarter" when the query means "authored at any time, TOUCHED in this window" — a
  // systematic overstatement. It lives above the first `##`, so its scope is the preamble.
  test.each([
    ["the authorship-derived ownership disclaimer", "authorship-derived", "Ownership"],
    ["the ownership list-truncation clause", "list truncated at the display limit", "Ownership"],
    ["the unattributable-incidents clause", "no indexed assignee or resolver", "Incidents"],
    ["the unattributable-decisions clause", "no indexed author", "Decisions"],
    ["the last-modified window clause from the preamble", "last-modified, not created", "preamble"],
  ])("rejects a rewrite that drops %s", (_clause, fragment, scope) => {
    const brief = populatedNegotiateBrief();
    const md = withoutLine(renderNegotiate(brief), fragment);
    const v = contractViolations(brief, md);
    // Deleting the LINE drops every anchor on it, and each is reported separately (F27) — a
    // two-sentence disclosure yields two violations. Derived from the disclosure rather than
    // hardcoded, so this still fails if a deletion takes an UNRELATED disclosure with it, which
    // is what the original `toHaveLength(1)` was really guarding.
    const owner = requiredPhrases(brief).find((d) => d.line.includes(fragment));
    expect(owner).toBeDefined();
    expect(v).toHaveLength(owner?.anchors.length ?? 0);
    for (const violation of v) expect(violation).toContain(scope);
  });

  test("the window clause cannot be satisfied from inside a section", () => {
    // Preamble scope, not a document-wide substring search: a rewrite that deletes the
    // clause from the header and mentions it under some section has still dropped the
    // disclosure from the place every count below it is read against.
    const brief = populatedNegotiateBrief();
    const md = `${withoutLine(renderNegotiate(brief), "last-modified, not created")}\n\n## Notes\n\nthe index records last-modified, not created`;
    // Both of the window entry's anchors are still missing FROM THE PREAMBLE: re-stating one of
    // them under a section satisfies neither, because preamble scope is not a document-wide
    // substring search (F27 made this two anchors, not one).
    const windowEntry = requiredPhrases(brief).find((d) => d.scope.kind === "preamble");
    expect(contractViolations(brief, md)).toHaveLength(windowEntry?.anchors.length ?? 0);
  });

  test("a truncation clause is required only when the list WAS truncated", () => {
    // The inverse defect: requiring a phrase the renderer never emits would reject every
    // synthesis of an untruncated brief — the guard failing open into failing useless.
    const brief = populatedNegotiateBrief();
    const untruncated = {
      ...brief,
      ownership: { ...brief.ownership, truncated: false },
    } as NegotiateBrief;
    expect(requiredPhrases(untruncated)).toHaveLength(4);
    expect(contractViolations(untruncated, renderNegotiate(untruncated))).toEqual([]);
  });

  test("an unattributable clause is required only when the count is non-zero", () => {
    const brief = populatedNegotiateBrief();
    const none = {
      ...brief,
      incidents: { ...brief.incidents, unattributable: 0 },
    } as NegotiateBrief;
    expect(requiredPhrases(none)).toHaveLength(4);
    expect(contractViolations(none, renderNegotiate(none))).toEqual([]);
  });
});

describe("glossary agent-authored provenance", () => {
  test("the disclosure anchors the fixed capture fragment and carries it in its line", () => {
    const d = glossaryProvenanceDisclosure("WAL", "agent");
    expect(d?.anchors).toEqual([AGENT_CAPTURE_ANCHOR]);
    expect(d?.line).toContain(AGENT_CAPTURE_ANCHOR);
  });

  test("term-mode render includes the line and dropping it is a violation", () => {
    const brief = glossaryBrief([glossaryEntry({ term: "WAL", definitionSource: "agent" })]);
    const md = renderGlossary(brief);
    expect(md).toContain(AGENT_CAPTURE_ANCHOR);
    expect(contractViolations(brief, md)).toEqual([]);
    expect(contractViolations(brief, withoutLine(md, AGENT_CAPTURE_ANCHOR))).toHaveLength(1);
  });

  test("list-mode marks agent entries agent-authored and manual ones authored", () => {
    const out = renderGlossaryTermsSection([
      glossaryEntry({ term: "WAL", definitionSource: "agent" }),
      glossaryEntry({ term: "CDR", definitionSource: "manual" }),
      glossaryEntry({ term: "LLMT", definitionSource: "llm" }),
    ]);
    expect(out).toMatch(/\*\*WAL\*\*.* — agent-authored/);
    expect(out).toMatch(/\*\*CDR\*\*.* — authored/);
    expect(out).not.toMatch(/\*\*LLMT\*\*.* — (agent-)?authored/);
  });
});

describe("glossary definition-provenance disclosures", () => {
  test("the canonical render satisfies the entry's provenance requirement", () => {
    const brief = glossaryBrief([glossaryEntry({ term: "CDR", definitionSource: "manual" })]);
    expect(requiredPhrases(brief)).toHaveLength(1);
    expect(contractViolations(brief, renderGlossary(brief))).toEqual([]);
  });

  test("rejects a rewrite that drops the authored-in-config provenance line", () => {
    const brief = glossaryBrief([glossaryEntry({ term: "CDR", definitionSource: "manual" })]);
    const md = withoutLine(renderGlossary(brief), "not derived from indexed sources");
    const v = contractViolations(brief, md);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("CDR");
  });

  test("rejects a rewrite that drops the no-LLM snippet provenance line", () => {
    const brief = glossaryBrief([glossaryEntry({ term: "CDR", definitionSource: "snippet" })]);
    const md = withoutLine(renderGlossary(brief), "no LLM configured");
    const v = contractViolations(brief, md);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("CDR");
  });

  test("an LLM-written definition requires nothing — it has no provenance caveat to keep", () => {
    const brief = glossaryBrief([glossaryEntry({ term: "CDR", definitionSource: "llm" })]);
    expect(requiredPhrases(brief)).toEqual([]);
  });

  test("requires nothing beyond the FIRST entry — term mode renders only that one", () => {
    // `renderGlossaryBody` takes `entries[0]` and ignores the rest. A requirement derived
    // from a later entry would name a `## <term>` section the brief never rendered, so every
    // violation report would be "missing required section" and no glossary rewrite could
    // ever be accepted.
    const brief = glossaryBrief([
      glossaryEntry({ term: "CDR", definitionSource: "llm" }),
      glossaryEntry({ term: "widget", definitionSource: "snippet" }),
    ]);
    expect(requiredPhrases(brief)).toEqual([]);
    expect(contractViolations(brief, renderGlossary(brief))).toEqual([]);
  });

  test("list mode requires nothing — its entries carry no provenance sentence", () => {
    // The same false-positive risk from the other direction: `renderGlossaryList` writes one
    // line per entry and no provenance caveat at all, so requiring one would reject every
    // list-mode synthesis over a disclosure the renderer never wrote.
    const brief = {
      ...glossaryBrief([glossaryEntry({ definitionSource: "manual" })]),
      mode: "list" as const,
    };
    expect(requiredPhrases(brief)).toEqual([]);
    expect(contractViolations(brief, renderGlossary(brief))).toEqual([]);
  });
});

function whyBriefWithChangeSubject(): WhyBrief {
  return {
    kind: "why",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 0,
    gaps: [],
    query: { ref: "https://github.com/acme/web/pull/482", line: null },
    subject: null,
    changeSubject: {
      itemId: "github:acme/web#482",
      entityId: "e-1",
      repo: "acme/web",
      number: 482,
      url: "https://github.com/acme/web/pull/482",
      title: "Fix retry backoff",
      modifiedAt: 1_700_000_000_000,
    },
    findings: [],
  };
}

describe("why change-subject disclosure", () => {
  // Same fixture-integrity role as the negotiate/glossary tests above: if the predicate stops
  // firing, requiredPhrases silently returns [] and the "rejects" test below passes while
  // guarding nothing.
  test("a resolved change subject requires the lane-caveat disclosure", () => {
    expect(requiredPhrases(whyBriefWithChangeSubject())).toHaveLength(1);
  });

  test("the canonical render satisfies the requirement", () => {
    const brief = whyBriefWithChangeSubject();
    expect(contractViolations(brief, renderWhy(brief))).toEqual([]);
  });

  test("a synthesised rewrite that drops the disclosure is rejected", () => {
    // This is the bug I31 PR 1 closed for negotiate/glossary and this branch reopened for
    // `why`: `ctx.runner` set means an LLM rewrite of the preamble prose is possible, and
    // without this requirement it could drop "authorship needs a line" silently, leaving a
    // brief two lanes shorter than the deterministic one with no explanation.
    const brief = whyBriefWithChangeSubject();
    const md = withoutLine(renderWhy(brief), "authorship needs a line");
    const v = contractViolations(brief, md);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("preamble");
  });

  test("a null changeSubject (miss) requires nothing — its own line is a different disclosure", () => {
    const brief = { ...whyBriefWithChangeSubject(), changeSubject: null };
    expect(requiredPhrases(brief)).toEqual([]);
  });

  test("an absent changeSubject (the ref arm) requires nothing", () => {
    const { changeSubject: _drop, ...rest } = whyBriefWithChangeSubject();
    const brief = rest as WhyBrief;
    expect(requiredPhrases(brief)).toEqual([]);
  });
});

describe("a rewrite that drops only sentence 2 is rejected (F27)", () => {
  /**
   * The audit's red-prove, verbatim: "feed `contractViolations` a rewrite with sentence 2
   * removed; it must fail. Today it passes."
   *
   * This is the shape observed live. An accepted `negotiate` synthesis kept "the index records
   * last-modified, not created" and dropped "Two lanes sit outside it: decisions windows on its
   * recorded decision date, and ownership is not windowed at all" — so the brief shipped telling
   * a reader that "last 90d" applied to an all-time ownership snapshot.
   *
   * The surviving anchor was not in the dropped sentence at all, which is sharper than the bound
   * the I31 docs already concede ("a phrase check proves a fragment survived, not that its
   * sentence still means the same thing").
   */
  test("keeping sentence 1 of the window clause is no longer enough", () => {
    const brief = populatedNegotiateBrief();
    const truncated = renderNegotiate(brief).replace(
      /_window:[^\n]*_/,
      "_window: last 90d — the index records last-modified, not created._",
    );
    expect(truncated).toContain("last-modified, not created");
    expect(truncated).not.toContain("Two lanes sit outside it");

    const violations = contractViolations(brief, truncated);
    expect(violations.some((v) => v.includes("Two lanes sit outside it"))).toBe(true);
  });

  test("keeping sentence 1 of the ownership clause is no longer enough", () => {
    const brief = populatedNegotiateBrief();
    const truncated = renderNegotiate(brief).replace(
      /- this is authorship-derived ownership[^\n]*/,
      "- this is authorship-derived ownership — who wrote the lines, not who is formally accountable.",
    );
    expect(truncated).toContain("authorship-derived");
    expect(truncated).not.toContain("CODEOWNERS and on-call rotations are not factored");

    const violations = contractViolations(brief, truncated);
    expect(violations.some((v) => v.includes("CODEOWNERS"))).toBe(true);
  });
});

describe("windowLabel states the window that was actually queried", () => {
  // Regression: the unit was chosen by MAGNITUDE and then rounded within it, so `--since 36h`
  // printed "2d" and `--since 90m` printed "2h" — bounds a third wider than the lanes queried,
  // stated one line above the unconditional "Counts and entries below cover only this window"
  // disclosure. The window clause cannot itself be wrong about the window; that is the whole
  // reason this helper replaced `Math.round(span / 86_400_000)`.
  test("a duration that does not divide evenly steps down rather than rounding up", () => {
    expect(windowLabel(36 * 3_600_000)).toBe("36h");
    expect(windowLabel(90 * 60_000)).toBe("90m");
  });

  test("an evenly-divisible duration still uses the coarsest unit", () => {
    expect(windowLabel(7 * 86_400_000)).toBe("7d");
    expect(windowLabel(6 * 3_600_000)).toBe("6h");
    expect(windowLabel(15 * 60_000)).toBe("15m");
  });

  test("a duration divisible by nothing falls through to exact milliseconds", () => {
    // Exact, not pretty: "2m" for 90 seconds would be the same misstatement one unit down.
    expect(windowLabel(90_000)).toBe("90000ms");
    expect(windowLabel(0)).toBe("0ms");
    expect(windowLabel(1)).toBe("1ms");
  });
});

describe("changelog's unconditional disclosure does not contradict its sibling", () => {
  // It used to say each entry is placed by when it happened "rather than when the index last
  // touched it", full stop. The very next preamble sentence then discloses that N entries ARE
  // timed from the index's last-touch column — two adjacent claims about the same entries, one
  // of them false. A wrong disclosure is the failure I31 names, not a wording preference: the
  // reader who believes the first sentence has no reason to read the second.
  test("it claims event timing only where an event field carries the time", () => {
    const [first] = changelogDisclosures({ indexTimedCount: 3, truncatedCount: 0 });
    if (first === undefined) throw new Error("the unconditional disclosure is missing");
    expect(first.line).toContain("wherever an event field carries that time");
    expect(first.line).not.toContain("happened rather than when the index last touched it");
  });

  test("both of its anchors still occur in the line they guard", () => {
    const [first] = changelogDisclosures({ indexTimedCount: 0, truncatedCount: 0 });
    if (first === undefined) throw new Error("the unconditional disclosure is missing");
    expect(first.anchors).toHaveLength(2);
    for (const anchor of first.anchors) expect(first.line).toContain(anchor);
  });
});

describe("changelog's counted disclosures agree with their own number", () => {
  // `entr(y/ies)` was reaching the reader verbatim — a source-side shorthand that escaped into
  // the artifact, in the preamble where this brief asks to be trusted.
  test("a count of one renders a singular noun AND a singular verb", () => {
    const one = changelogDisclosures({ indexTimedCount: 1, truncatedCount: 1 });
    expect(one[1]?.line).toContain("1 entry is timed from");
    expect(one[2]?.line).toContain("1 further entry was truncated");
  });

  test("a count above one renders the plural", () => {
    const many = changelogDisclosures({ indexTimedCount: 3, truncatedCount: 4 });
    expect(many[1]?.line).toContain("3 entries are timed from");
    expect(many[2]?.line).toContain("4 further entries were truncated");
  });

  test("no disclosure ships the source-side placeholder", () => {
    for (const d of changelogDisclosures({ indexTimedCount: 2, truncatedCount: 2 })) {
      expect(d.line).not.toContain("entr(y/ies)");
    }
  });
});
