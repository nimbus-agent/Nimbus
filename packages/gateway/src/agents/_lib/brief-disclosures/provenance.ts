/** Disclosures about where a claim came from: captured, derived or another subject. */

import type { GlossaryEntry } from "../glossary-types.ts";
import { type Disclosure, section } from "./disclosure.ts";

// ---------------------------------------------------------------------------
// glossary
// ---------------------------------------------------------------------------

/**
 * Labels a definition that was not synthesized by an LLM, so the reader can weigh it.
 * An `llm` (or absent) source has no provenance caveat to keep, and requires nothing.
 *
 * The heading is the TERM — `render.ts` renders `## <term>` — which the section scope
 * accommodates unchanged, since it carries a computed string rather than a fixed one.
 * Only `term` mode reaches this: `list` mode renders one line per entry under no heading
 * of its own and emits no provenance sentence, so requiring one there would reject every
 * list-mode synthesis for a disclosure the renderer never wrote.
 */
export function glossaryProvenanceDisclosure(
  term: string,
  source: GlossaryEntry["definitionSource"],
): Disclosure | undefined {
  if (source === "snippet") {
    return {
      scope: section(term),
      line: "- _Definition quoted verbatim from a source; no LLM configured._",
      anchors: ["no LLM configured"],
    };
  }
  if (source === "manual") {
    return {
      scope: section(term),
      line: "- _Authored in `nimbus.toml`; not derived from indexed sources._",
      anchors: ["not derived from indexed sources"],
    };
  }
  if (source === "agent") {
    return {
      scope: section(term),
      line: `- _Agent-authored: ${AGENT_CAPTURE_ANCHOR}._`,
      anchors: [AGENT_CAPTURE_ANCHOR],
    };
  }
  return undefined;
}

/**
 * Owner-ACCEPTED agent text (capture sink, I28) is never presented as extracted or owner-authored
 * (spec § 5.4). The anchor is the fixed fragment — never a date, never the full sentence.
 */
export const AGENT_CAPTURE_ANCHOR = "captured via MCP, accepted by the owner";

export function decisionsAgentDisclosure(): Disclosure {
  return {
    scope: section("Decisions"),
    line: `      source        agent-authored (${AGENT_CAPTURE_ANCHOR})`,
    anchors: [AGENT_CAPTURE_ANCHOR],
  };
}

// ---------------------------------------------------------------------------
// why — change arm
// ---------------------------------------------------------------------------

/**
 * The change-arm caveat `renderWhySubjectLine` (`render.ts`) prints under a resolved
 * `changeSubject`: two of the six lanes — authorship and downstream — cannot answer a
 * pull-request URL, because both are file/line lanes by nature and a `prUrl` question never
 * had one. Lives in the preamble, not a section: `renderWhy` puts it directly under the
 * subject line, above the first `##` lane heading.
 *
 * Anchored on "authorship needs a line" rather than the whole sentence, for the same reason
 * every anchor in this module is a factual fragment: it is the half that cannot be dropped
 * without losing the meaning, and it stops short of the sentence's tail (the `nimbus impact
 * <url>` pointer), which is incidental phrasing a rewrite is free to restate.
 */
export function whyChangeSubjectDisclosure(): Disclosure {
  return {
    scope: { kind: "preamble" },
    line:
      "_Asked about a change: authorship needs a line (`nimbus why <file>:<line>`), " +
      "and downstream impact is `nimbus impact <url>`._",
    anchors: ["authorship needs a line"],
  };
}
