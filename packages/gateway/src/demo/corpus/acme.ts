import type { TourStepKind } from "../../agents/_lib/tour-types.ts";
import { background } from "./acme/background.ts";
import { KNOWLEDGE_MESSAGES } from "./acme/knowledge-messages.ts";
import { ONCALL_SHIFTS } from "./acme/oncall-shifts.ts";
import { PEOPLE, SERVICES } from "./acme/org.ts";
import { SAM_TODAY_ISSUES, SAM_TODAY_PRS, SAM_TODAY_REVIEWS } from "./acme/persona-today.ts";
import { COMMITS, FILES } from "./acme/repository.ts";
import {
  STORY_CI_RUNS,
  STORY_DEPLOY,
  STORY_INCIDENTS,
  STORY_ISSUES,
  STORY_PRS,
  STORY_REVIEWS,
} from "./acme/storyline.ts";
import { type DemoCorpus, MINUTE } from "./types.ts";

export { PAGE_FOLLOW_UPS, PAGING_INCIDENT } from "./acme/storyline.ts";

/**
 * "Acme" — a fictional org seeded by `nimbus demo` (spec § 4.3). One connected storyline every
 * tour brief reaches from a different angle:
 *   ticket PAY-231 → PR #412 (Dana) changes src/retry/backoff.ts → merged → deployed to
 *   payment-service at T−11m (finished ~T−8m) → a P1 assigned to the demo persona (Sam) that
 *   `demo.firePage` fires at T (NOT seeded — see `PAGING_INCIDENT`) → chat naming the service
 *   follows the page → a same-service incident 3 weeks earlier → all blame on src/retry is Dana's
 *   (bus factor 1).
 * Everything else is background so standup / expert / stats / changelog / glossary / decisions
 * have real content. Nothing here is real: every domain is `.example`.
 */

/**
 * The demo tour, as selector CANDIDATES — `seedDemoCorpus` turns each into a `TourStep` through
 * `tourStepFor(kind, candidate, true)`, the same constructor `nimbus wow`'s planner uses, so the
 * printed `command` and the executed `args` come from one value here.
 *
 * Unlike `nimbus wow`'s selectors these are FIXED: the demo corpus is deterministic, so the three
 * steps that tell its one storyline are chosen here rather than rediscovered from the index. The
 * order is the order the story reads in: the page, then the line that caused it, then who owns
 * that code. The titles are byte-identical to the headers the release gate
 * (`scripts/release/assert-demo-tour.ts`) greps for.
 *
 * `why` deliberately keeps a RELATIVE ref: `nimbus why` resolves it against the configured root,
 * and that relative form is what the docs and the release gate print.
 */
export const ACME_TOUR_STEPS = [
  {
    kind: "oncall",
    title: "On-call triage",
    // The brief the page that `demo.firePage` just fired PUSHED — the newest pushed brief, so no
    // incident id is needed here (`nimbus oncall --incident pagerduty:PDEMO412` still works after
    // the page, so it stays a valid command to suggest).
    args: ["pushed"],
    reason: "the page that just fired",
  },
  {
    kind: "why",
    title: "Why this line changed",
    args: ["src/retry/backoff.ts:42"],
    reason: "the capped-backoff line",
  },
  {
    kind: "owners",
    title: "Who owns this code",
    args: ["src/retry"],
    reason: "bus factor 1",
  },
] as const satisfies readonly {
  kind: TourStepKind;
  title: string;
  args: readonly string[];
  reason: string;
}[];

export function buildAcmeCorpus(): DemoCorpus {
  const bg = background();
  return {
    people: PEOPLE,
    meKey: "sam",
    services: SERVICES,
    commits: COMMITS,
    files: FILES,
    issues: [...STORY_ISSUES, ...SAM_TODAY_ISSUES],
    pullRequests: [...bg.prs, ...STORY_PRS, ...SAM_TODAY_PRS],
    reviews: [...bg.reviews, ...STORY_REVIEWS, ...SAM_TODAY_REVIEWS],
    ciRuns: [...bg.ciRuns, ...STORY_CI_RUNS],
    deployments: [...bg.deployments, STORY_DEPLOY],
    incidents: [...bg.incidents, ...STORY_INCIDENTS],
    oncallShifts: ONCALL_SHIFTS,
    messages: KNOWLEDGE_MESSAGES,
    pagerdutyLastSyncOffsetMs: -2 * MINUTE,
  };
}
