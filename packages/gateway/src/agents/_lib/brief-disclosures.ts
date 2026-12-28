/**
 * The disclosure sentences that sit INTERLEAVED with the numbers they qualify, and the
 * anchors `brief-contract.ts` requires to survive a synthesis rewrite (invariant **I31**).
 *
 * Why this module exists: I31 PR 1 made whole-section disclosures (`## Gaps` and
 * `negotiate`'s two reserved sections) safe BY CONSTRUCTION — they are held out of the
 * model prompt and re-attached verbatim, so no check is involved. That mechanism is
 * unavailable to a sentence living inside prose the model is meant to rewrite, and the
 * fallback — an anchor-phrase check — was two independent copies of the same string: a
 * literal in `render.ts` and a matching literal in `brief-contract.ts`. Editing one and not
 * the other yields a guard requiring a phrase nothing renders (which rejects every
 * synthesis) or a rendered disclosure nothing guards (the gap this closes). Both sides now
 * read the SAME constant, so the two can no longer drift.
 *
 * The presence PREDICATE lives here too, not just the text: `negotiateOwnershipDisclosures`
 * decides whether a truncation clause applies, and the renderer only asks whether it got
 * one. A predicate re-derived at the guard would be a third copy free to drift from the
 * render condition — the same defect one level down.
 */

export { changelogDisclosures, standupDisclosures } from "./brief-disclosures/activity-windows.ts";
export type { Disclosure, DisclosureScope } from "./brief-disclosures/disclosure.ts";
export {
  negotiateAgentActionDisclosures,
  negotiateDecisionsDisclosure,
  negotiateIncidentsDisclosure,
  negotiateNotComputedDisclosure,
  negotiateNotComputedSection,
  negotiateOwnershipDisclosures,
  negotiateSubjectVoice,
  negotiateWindowDisclosure,
  windowLabel,
} from "./brief-disclosures/negotiate.ts";
export { oncallDisclosures } from "./brief-disclosures/oncall.ts";
export {
  AGENT_CAPTURE_ANCHOR,
  decisionsAgentDisclosure,
  glossaryProvenanceDisclosure,
  whyChangeSubjectDisclosure,
} from "./brief-disclosures/provenance.ts";
