/** The empty cohort, the watcher proposals, and the brief for a tracker that cannot be analysed. */

import type { CohortResult } from "../../premortem/cohort.ts";
import {
  clearProposalTombstones,
  proposeWatchers,
  type WatcherProposal,
} from "../../premortem/watcher-proposals.ts";
import type { GapNote } from "../_lib/findings.ts";
import type { PremortemBrief } from "../_lib/premortem-types.ts";
import type { PremortemContext } from "./context-types.ts";
import {
  foreignTrackerDetail,
  pushUnconditionalGaps,
  unmappedWatcherServicesGap,
} from "./coverage-gaps.ts";

export function emptyCohort(): CohortResult {
  return { members: [], scannedCount: 0, oldestResolvedAtMs: null };
}

/**
 * The four lanes, IN ORDER — not via `AgentCoordinator`, unlike the
 * independent-lane agents (`ownership.ts`, `decisions.ts`): each lane here
 * depends on the previous one's output (services -> cohort -> risks; services
 * -> themes), so there is no independent work to parallelize, and `bun:sqlite`
 * is synchronous regardless — wrapping these calls in `Promise.all` would
 * change nothing about wall-clock time, only add a layer that looks parallel
 * and is not.
 *
 * Lane 1: resolve `epicRef` to a Jira epic; `--service` overrides derivation
 * entirely. Lane 2: `selectCohort`. Lane 3: `computeRisks`, fed the three
 * queries this module owns (`reviewDragMedianMs`, `repoReviewMedianMs`,
 * `incidentCoupledCount`). Lane 4: `themesForServices` — no model call on
 * this path.
 *
 * `proposeWatchers` is NOT a lane: it depends only on lane 1's `services`, so
 * it runs as soon as those exist, before the cohort is even selected. It used
 * to sit inside the cohort branch, which meant an epic with no comparable
 * history got no proposal at all.
 */
/**
 * Propose (paused) watchers for the epic's affected services, plus the gap note
 * for any service that maps to no configured deployment id.
 *
 * Split out of `buildPremortemBrief` for cognitive complexity (Sonar S3776, scored 30).
 *
 * Deliberately a function of the TARGET's affected services, NOT of the cohort:
 * an epic with no comparable history still has services worth watching. These
 * calls used to sit inside the `cohort.members.length > 0` branch, so a
 * first-of-its-kind epic — exactly the one whose risks are least knowable from
 * history — silently got no proposal and no `--repropose`, while the docs
 * promised one watcher per affected service unconditionally.
 *
 * `repropose` clears THIS epic's tombstones BEFORE proposing, so a deliberately-
 * deleted watcher is created fresh (paused) instead of staying `suppressed`.
 * Scoped to `epicItemId` — never a global clear.
 */
export function buildWatcherProposals(
  ctx: PremortemContext,
  args: {
    epicItemId: string;
    services: readonly string[];
    now: number;
    configIdFor: ((service: string) => string | null) | undefined;
    repropose: boolean;
  },
): { watchers: WatcherProposal[]; gap: GapNote | undefined } {
  const { epicItemId, services, now, configIdFor, repropose } = args;
  if (repropose) {
    clearProposalTombstones(ctx.db, epicItemId);
  }
  const proposal = proposeWatchers(ctx.db, {
    epicItemId,
    services: [...services],
    nowMs: now,
    resolveConfigServiceId: configIdFor ?? (() => null),
  });
  return {
    watchers: proposal.proposals,
    gap:
      proposal.unmappedServices.length > 0
        ? unmappedWatcherServicesGap(proposal.unmappedServices, configIdFor !== undefined)
        : undefined,
  };
}

/**
 * The brief returned when the ref names a tracker pre-mortem does not cover.
 *
 * Every measured field is empty and the single gap says why — an empty brief with no explanation
 * would read as "nothing to worry about" rather than "nothing was looked at". Split out of
 * {@link buildPremortemBrief} so that function's happy path is not preceded by a 20-line literal
 * (Sonar `S3776`).
 */
export function foreignTrackerBrief(
  epicRef: string,
  now: number,
  start: number,
  query: PremortemBrief["query"],
): PremortemBrief {
  const gaps: GapNote[] = [
    {
      category: "missing_relation_emit",
      detail: foreignTrackerDetail(epicRef),
      remediation:
        "Pass a Jira epic key, e.g. `PROJ-120` or `jira:PROJ-120`, or a Linear project, e.g. " +
        "`linear:<slug id>`.",
    },
  ];
  pushUnconditionalGaps(gaps, null);
  return {
    kind: "premortem",
    agentVersion: 1,
    generatedAt: now,
    latencyMs: Math.round(performance.now() - start),
    gaps,
    query,
    epic: null,
    services: [],
    cohort: emptyCohort(),
    risks: [],
    themes: [],
    watchers: [],
  };
}
