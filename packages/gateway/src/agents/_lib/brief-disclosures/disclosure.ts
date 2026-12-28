/** What a disclosure is, and the wording several brief kinds share. */

/** Where in a brief a disclosure must survive. */
export type DisclosureScope =
  /**
   * A level-2 section, matched by normalized PREFIX exactly as `sectionBody` defines it —
   * `render.ts` emits headings like `## Ownership — services: checkout`, and exact equality
   * would report a perfectly good section missing and reject the rewrite.
   */
  | { readonly kind: "section"; readonly heading: string }
  /**
   * Everything above the first level-2 heading. `renderNegotiate` puts the window clause
   * there, so no section-scoped requirement can reach it.
   */
  | { readonly kind: "preamble" };

/** One disclosure: the line a renderer emits, and the fragment that must survive a rewrite. */
export type Disclosure = {
  readonly scope: DisclosureScope;
  /** The exact text the renderer emits. */
  readonly line: string;
  /**
   * The fragment `contractViolations` requires, normalized-compared inside `scope`.
   *
   * An anchor MUST be a phrase that cannot occur unless the disclosure is present. An
   * earlier draft of this work used `not necessarily` for the decisions line; that is
   * ordinary prose, and a rewrite saying "this is not necessarily a problem" under
   * `## Decisions` would satisfy the guard with the disclosure gone — a false negative in
   * an honesty guard, the worst direction to fail. Every anchor below is drawn from the
   * FACTUAL clause of its sentence, which is also the half that cannot be dropped without
   * losing the meaning.
   *
   * Anchors also stop short of each sentence's tail, because the tail is variable: the
   * decisions line ends "not necessarily yours"/"…theirs" depending on `--person`, so an
   * anchor including it would be inert for half of all briefs.
   *
   * PLURAL, and ALL are required (F27). It was a single `anchor`, on the design assumption of
   * one sentence per entry — two entries broke it. A `line` carrying two independent
   * disclosures with one anchor drawn from the first sentence let a rewrite keep sentence 1,
   * drop sentence 2 and ship: observed live on `negotiate`, where the dropped sentence was the
   * one saying `## Decisions` and `## Ownership` are NOT filtered by the window printed above
   * them. `disclosure-anchor-coverage.test.ts` fails when a sentence is added without an anchor.
   */
  readonly anchors: readonly string[];
};

export function section(heading: string): DisclosureScope {
  return { kind: "section", heading };
}

/**
 * `entry is` / `entries are` — the SUBJECT and its verb together, because English agreement runs
 * across both and picking the noun alone still ships "1 entry are timed from…".
 *
 * These sentences are read by a human, and `entr(y/ies)` was appearing verbatim in the rendered
 * brief: a source-side shorthand that escaped into the artifact. Not a disclosure-integrity
 * failure — the claim was intact — but the preamble is where this brief asks to be trusted, and
 * a placeholder printed there reads as an unfinished one.
 */
export function entryClause(n: number, verb: "be" | "wasWere"): string {
  if (verb === "be") return n === 1 ? "entry is" : "entries are";
  return n === 1 ? "entry was" : "entries were";
}

/** The closing line of a preamble whose lists were cut at the display limit. */
export function truncationDisclosure(truncatedCount: number): Disclosure {
  return {
    scope: { kind: "preamble" },
    line:
      `${String(truncatedCount)} further ` +
      `${entryClause(truncatedCount, "wasWere")} truncated at the display limit.`,
    anchors: ["truncated at the display limit"],
  };
}
