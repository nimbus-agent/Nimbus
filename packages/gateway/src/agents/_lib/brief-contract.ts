import { accessReviewDisclosures } from "./access-review-disclosures.ts";
import type { Disclosure } from "./brief-disclosures.ts";
import {
  changelogDisclosures,
  decisionsAgentDisclosure,
  glossaryProvenanceDisclosure,
  negotiateAgentActionDisclosures,
  negotiateDecisionsDisclosure,
  negotiateIncidentsDisclosure,
  negotiateNotComputedDisclosure,
  negotiateOwnershipDisclosures,
  negotiateWindowDisclosure,
  oncallDisclosures,
  standupDisclosures,
  whyChangeSubjectDisclosure,
} from "./brief-disclosures.ts";
import type { SynthInput } from "./brief-kinds.ts";
import { assertNeverBrief } from "./brief-kinds.ts";
import { depsUpdateDisclosures } from "./deps-disclosures.ts";
import { excellenceDisclosures } from "./excellence-disclosures.ts";
import { normalizeSectionText, preambleBody, sectionBody } from "./markdown-sections.ts";
import { postureDisclosures, postureSummaryViolations } from "./posture-disclosures.ts";
import { depsUpdateHeadLines } from "./render.ts";
import { securityDisclosures } from "./security-disclosures.ts";
import { securityIncidentDisclosures } from "./security-incident-disclosures.ts";
import { supplyChainDisclosures } from "./supply-chain-disclosures.ts";

/**
 * All SEVEN nullable negotiate lanes (`negotiate-types.ts:103-109`). `null` means the lane
 * could not be computed and MUST say so; a non-null lane reporting zero is a real
 * measurement and requires nothing — guarding it would invert the "null is not 0" rule the
 * whole honesty contract rests on.
 */
const NEGOTIATE_LANES = [
  ["authoredPrs", "PRs authored"],
  ["reviewedPrs", "PRs reviewed"],
  ["incidents", "Incidents"],
  ["tickets", "Tickets"],
  ["ownership", "Ownership"],
  ["decisions", "Decisions"],
  ["writing", "Writing"],
] as const;

/** The negotiate arm of `requiredPhrases`, split out to keep that function under S3776. */
function negotiateRequiredPhrases(brief: Extract<SynthInput, { kind: "negotiate" }>): Disclosure[] {
  // Qualifies every count in the brief, so it is required unconditionally.
  const out: Disclosure[] = [negotiateWindowDisclosure(brief.query.sinceMs, brief.generatedAt)];
  for (const [field, heading] of NEGOTIATE_LANES) {
    if (brief[field] === null) out.push(negotiateNotComputedDisclosure(heading));
  }
  // A null lane renders ONLY its "could not be computed" section — none of the interleaved
  // sentences below exist in that brief, so requiring one would reject every synthesis of
  // a partially-failed brief.
  if (brief.ownership !== null) {
    const ownership = negotiateOwnershipDisclosures(brief.ownership);
    if (ownership.truncation !== undefined) out.push(ownership.truncation);
    out.push(ownership.accountability);
  }
  if (brief.incidents !== null) {
    const incidents = negotiateIncidentsDisclosure(brief.incidents);
    if (incidents !== undefined) out.push(incidents);
  }
  if (brief.decisions !== null) {
    out.push(negotiateDecisionsDisclosure(brief.decisions, brief.subject));
  }
  // Same builder and the same `null` gate as `renderNegotiateTickets`/`renderNegotiateWriting`,
  // so the guard requires exactly the agent-action lines the renderer emitted.
  if (brief.tickets !== null) {
    out.push(...negotiateAgentActionDisclosures("Tickets", brief.tickets.agentActions));
  }
  if (brief.writing !== null) {
    out.push(...negotiateAgentActionDisclosures("Writing", brief.writing.agentActions));
  }
  return out;
}

/**
 * The glossary arm of `requiredPhrases`. Mirrors `renderGlossaryBody` exactly: `miss` and
 * `list` mode render no provenance sentence at all, and `term` mode renders `entries[0]`
 * and nothing else.
 */
function glossaryRequiredPhrases(
  brief: Extract<SynthInput, { kind: "glossary" }>,
): readonly Disclosure[] {
  if (brief.mode !== "term") return [];
  const entry = brief.entries[0];
  if (entry === undefined) return [];
  const provenance = glossaryProvenanceDisclosure(entry.term, entry.definitionSource);
  return provenance === undefined ? [] : [provenance];
}

/**
 * The why arm of `requiredPhrases`. `renderWhySubjectLine` (`render.ts`) prints the
 * change-arm caveat ONLY when `changeSubject` resolved to a subject — a `null` changeSubject
 * renders the distinct "did not resolve to a pull request in your index" miss line instead,
 * and an absent one (the ref arm) never reaches this branch at all — so the requirement
 * follows that same `!= null` check exactly.
 */
function whyRequiredPhrases(brief: Extract<SynthInput, { kind: "why" }>): readonly Disclosure[] {
  return brief.changeSubject != null ? [whyChangeSubjectDisclosure()] : [];
}

/**
 * The oncall arm of `requiredPhrases`. Every oncall disclosure is interleaved PREAMBLE prose the model
 * is asked to rewrite — the sync-freshness line above all, which qualifies WHICH INCIDENT was selected
 * rather than a count. Its three standing substrate notes live in the reserved `## Gaps` section instead
 * and need no anchor. Built from the SAME function and the SAME predicates the renderer calls, so the
 * guard can neither require a sentence the brief never rendered nor miss one it did.
 */
function oncallRequiredPhrases(
  brief: Extract<SynthInput, { kind: "oncall" }>,
): readonly Disclosure[] {
  return oncallDisclosures({
    syncAgeMs: brief.syncFreshness.ageMs,
    syncUnknown: brief.syncFreshness.reason !== null,
    hasDeployment: brief.deployment !== null,
    otherActiveCount: brief.otherActiveIncidents.length,
    assigneeScoped: brief.selection === "auto_assigned",
    truncatedCount: brief.truncatedCount,
  });
}

/** The decisions arm of `requiredPhrases`: the renderer says it only when an agent read an entry. */
function decisionsRequiredPhrases(
  brief: Extract<SynthInput, { kind: "decisions" }>,
): readonly Disclosure[] {
  return brief.entries.some((e) => e.extractionSource === "agent")
    ? [decisionsAgentDisclosure()]
    : [];
}

/**
 * The disclosures a rewrite of `brief` must not drop.
 *
 * Every entry is built by `brief-disclosures.ts` from the SAME constant the renderer emits,
 * and under the SAME predicate — the guard cannot require a phrase the brief never rendered
 * (which would reject every synthesis), and cannot miss one it did.
 *
 * The two kinds that have contractual strings delegate to a helper above. Keeping the arms
 * inline pushed this function to a cognitive complexity of 26 (Sonar S3776, limit 15); the
 * split is mechanical and the exhaustive kind list below is deliberately NOT folded into a
 * default, for the reason stated there.
 */
export function requiredPhrases(brief: SynthInput): readonly Disclosure[] {
  if (brief.kind === "negotiate") return negotiateRequiredPhrases(brief);
  if (brief.kind === "glossary") return glossaryRequiredPhrases(brief);
  if (brief.kind === "why") return whyRequiredPhrases(brief);
  // Every changelog disclosure is interleaved PREAMBLE prose the model is asked to rewrite, so
  // none of them can be withheld as a reserved section the way `## Gaps` is. Built from the SAME
  // function and the SAME predicates the renderer calls, so the guard can neither require a
  // sentence the brief never rendered nor miss one it did.
  if (brief.kind === "changelog") return changelogDisclosures(brief);
  // Every standup disclosure is interleaved PREAMBLE prose the model is asked to rewrite; its
  // two standing notes live in the reserved `## Gaps` section instead and need no anchor.
  if (brief.kind === "standup") return standupDisclosures(brief);
  if (brief.kind === "oncall") return oncallRequiredPhrases(brief);
  // Phase 8 S6: lanes that could not be computed, DORA gaps, unmeasured change halves and unsynced
  // flag providers, from the same builder the renderer calls.
  if (brief.kind === "excellence") return excellenceDisclosures(brief);
  // A scanner that is not connected contributes no findings; the preamble line says so, from the same builder the renderer calls.
  if (brief.kind === "security") return securityDisclosures(brief);
  if (brief.kind === "supply_chain") return supplyChainDisclosures(brief);
  if (brief.kind === "access_review") return accessReviewDisclosures(brief);
  if (brief.kind === "posture") return postureDisclosures(brief);
  if (brief.kind === "security_incident") return securityIncidentDisclosures(brief);
  // The PR cap, the upstream read status, local-only synthesis and what a score means, from the renderer's builder.
  // The title and repositories line too (`depsUpdateHeadLines`): only `## Verdict` may be reworded, never the scope.
  if (brief.kind === "deps_update") {
    return [
      ...depsUpdateDisclosures(brief),
      { scope: { kind: "preamble" }, line: "", anchors: depsUpdateHeadLines(brief) },
    ];
  }
  if (brief.kind === "decisions") return decisionsRequiredPhrases(brief);
  // Every other brief kind returns [] until its contractual strings are added.
  // Listed explicitly so a seventeenth kind is a COMPILE error, not a silent [].
  switch (brief.kind) {
    case "expert":
    case "impact":
    case "catchup":
    case "ghost":
    case "conflict":
    case "janitor":
    case "preflight":
    case "ownership":
    case "huddle":
    case "premortem":
    // The briefing is never handed to a model (OR-10-8); its disclosures are reserved blocks.
    case "briefing":
    // Nor is an incident record (OR-10-8, I57 (a)); its disclosures are reserved blocks.
    case "incident":
    // The Data Incident Brief is the same record, rendered with no model for a data trigger.
    case "incident_data":
    // The investigation's disclosures (actions, leads, gaps, freshness) are all reserved blocks (IC9a).
    case "incident_investigation":
    // The update text is one reserved block (IC9b); a rewrite cannot reword it.
    case "incident_update":
    // The post-mortem draft's disclosures are all reserved blocks (IC7a); a rewrite cannot drop them.
    case "incident_postmortem":
      return [];
    default:
      return assertNeverBrief(brief);
  }
}

/**
 * Which of `anchors` are absent from `haystack`, already normalized.
 *
 * EVERY anchor is checked, not the first (F27): one `line` can carry two independent
 * disclosures, and checking one of them let a rewrite drop the other and ship.
 */
function missingAnchors(haystack: string, anchors: readonly string[]): string[] {
  const normalized = normalizeSectionText(haystack);
  return anchors.filter((a) => !normalized.includes(normalizeSectionText(a)));
}

export function contractViolations(brief: SynthInput, markdown: string): string[] {
  const out: string[] = [];
  for (const { scope, anchors } of requiredPhrases(brief)) {
    if (scope.kind === "preamble") {
      for (const anchor of missingAnchors(preambleBody(markdown), anchors)) {
        out.push(`the brief preamble dropped required phrase "${anchor}"`);
      }
      continue;
    }
    const body = sectionBody(markdown, scope.heading);
    if (body === undefined) {
      out.push(`missing required section "${scope.heading}"`);
      continue;
    }
    for (const anchor of missingAnchors(body, anchors)) {
      out.push(`section "${scope.heading}" dropped required phrase "${anchor}"`);
    }
  }
  if (brief.kind === "posture") {
    out.push(...postureSummaryViolations(brief, sectionBody(markdown, "## Summary") ?? ""));
  }
  return out;
}
