import type { Database } from "bun:sqlite";
import { type CohortResult, childCountsFor, selectCohort } from "../premortem/cohort.ts";
import { affectedServicesForEpic } from "../premortem/epic-services.ts";
import { computeRisks, type Risk } from "../premortem/risks.ts";
import { mayBeUnminedEpics } from "../premortem/theme-discover.ts";
import { type PremortemTheme, themesForServices } from "../premortem/theme-store.ts";
import type { ResolveConfigServiceId, WatcherProposal } from "../premortem/watcher-proposals.ts";
import type { EpicTracker } from "../trackers/epics.ts";
import { azureGaps } from "./_lib/azure-gaps.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import type { GapNote } from "./_lib/findings.ts";
import type { PremortemBrief, PremortemEpicView, PremortemInput } from "./_lib/premortem-types.ts";
import type { PremortemContext } from "./premortem/context-types.ts";
import {
  cohortBodyTruncation,
  noAffectedServicesGap,
  pushUnconditionalGaps,
  unminedEpicsGap,
  unminedRefreshCaveat,
} from "./premortem/coverage-gaps.ts";
import { requireIndexedEpic, routeEpicRef } from "./premortem/epic-lookup.ts";
import {
  countIncidentCoupledEpics,
  makeConfigServiceIdResolver,
} from "./premortem/incident-coupling.ts";
import { reviewDragMedians } from "./premortem/pr-timings.ts";
import {
  buildWatcherProposals,
  emptyCohort,
  foreignTrackerBrief,
} from "./premortem/short-briefs.ts";

export type { PremortemContext } from "./premortem/context-types.ts";

const DEFAULT_MAX_CANDIDATE_SCAN = 200;
const DEFAULT_MAX_COHORT_SIZE = 10;
const DAY_MS = 86_400_000;
/** Below this span of cohort history, the honesty rule 1 gap fires. Judgment call, not a spec number. */
const HISTORY_SPAN_SHORT_MS = 180 * DAY_MS;

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The cohort-populated arm of {@link buildPremortemBrief}: risks, themes, and the three
 * conditional honesty gaps that only mean anything once there IS a cohort to compare the target
 * against.
 *
 * Split out to bring that function back under the cognitive-complexity gate (Sonar `S3776`,
 * which measured it at 24 against a limit of 15). Purely a move — same order, same
 * conditions, same gap texts — so the caller keeps deciding WHETHER there is a cohort and
 * this decides only what to say about one.
 */
function analyseCohort(
  db: Database,
  args: {
    tracker: EpicTracker;
    cohort: CohortResult;
    services: readonly string[];
    childCount: number;
    targetCreatedAtMs: number | null;
    epicRef: string;
    now: number;
    configIdFor: ResolveConfigServiceId | undefined;
  },
): { risks: Risk[]; themes: PremortemTheme[]; gaps: GapNote[] } {
  const { cohort, services, now } = args;
  const gaps: GapNote[] = [];
  const { reviewDragMedianMs, repoReviewMedianMs, forgesMissingTiming } = reviewDragMedians(
    db,
    args.tracker,
    cohort,
    services,
    now,
  );
  const incidentCoupling = countIncidentCoupledEpics(db, cohort.members, args.configIdFor);

  const risks = computeRisks({
    cohort: cohort.members,
    targetChildCount: args.childCount,
    // Passed through as `null`, never defaulted to `now`: a missing creation date is a
    // missing date, and defaulting it made the brief say "this epic is brand new" about an
    // epic of unknown age. `computeCycleTime` names the real cause instead.
    targetCreatedAtMs: args.targetCreatedAtMs,
    nowMs: now,
    reviewDragMedianMs,
    repoReviewMedianMs,
    forgesMissingTiming,
    incidentCoupling,
    // Structurally true, not merely intended: `selectCohort`'s candidate query is scoped by
    // `tracker.isEpicSql`, which carries its own `service = '<id>'`, so the cohort cannot blend
    // trackers with different cancel/done semantics.
    cohortIsMixedTracker: false,
  });

  const themes = themesForServices(db, services);
  // An UPPER BOUND, never a claim: the theme pass has one place in the arrival order, so a closed epic
  // indexed before it is not reached by `--refresh`, and the pass leaves no trace of an epic it
  // examined that yielded no theme.
  const unmined = mayBeUnminedEpics(db, args.tracker);
  if (unmined > 0) {
    gaps.push(unminedEpicsGap(args.tracker, unmined));
  }
  if (themes.length === 0) {
    gaps.push({
      category: "missing_connector",
      detail:
        "No pre-mortem themes have been extracted for these services yet. Possible " +
        "causes: the theme pass has not run yet; `[premortem].enabled = false`; " +
        "`[premortem].use_llm = false`; no local LLM was reachable; or every " +
        "previously-extracted theme was later demoted once its source items left the " +
        "index. The risk figures above are structural findings only, unaffected by this." +
        (unmined > 0 ? ` ${unminedRefreshCaveat(args.tracker)}` : ""),
      remediation: `Run \`nimbus pre-mortem ${args.epicRef} --refresh\`, or configure a local model and re-run.`,
    });
  }

  // Honesty rule 1 (conditional) — history span, silent when deep.
  if (
    cohort.oldestResolvedAtMs !== null &&
    now - cohort.oldestResolvedAtMs < HISTORY_SPAN_SHORT_MS
  ) {
    gaps.push({
      category: "missing_connector",
      detail:
        `${String(cohort.members.length)} ${args.tracker.epicNoun}(s), oldest closed ${isoDay(cohort.oldestResolvedAtMs)} ` +
        "— this is a short history, so the comparison above may not be representative yet.",
      remediation: `Run \`${args.tracker.reindexHint}\` to widen indexed history.`,
    });
  }

  // Honesty rule 2 (conditional) — truncated bodies, silent when none.
  const truncation = cohortBodyTruncation(
    db,
    cohort.members.map((m) => m.itemId),
  );
  if (truncation.truncated > 0) {
    gaps.push({
      category: "missing_relation_emit",
      detail:
        `${String(truncation.truncated)} of ${String(truncation.total)} source(s) in this ` +
        "cohort were indexed with a truncated body (`body_complete = 0`) — either migrated " +
        "before full-body indexing and never re-synced, or a connector configured below " +
        "`full` depth for that service; this brief does not distinguish which.",
    });
  }
  return { risks, themes, gaps };
}

function buildPremortemBrief(input: PremortemInput, ctx: PremortemContext): PremortemBrief {
  const start = performance.now();
  const now = Date.now();
  const overrides = input.serviceOverrides ?? [];
  const query = {
    epicRef: input.epicRef,
    serviceOverrides: overrides.length > 0 ? overrides : null,
  };

  const route = routeEpicRef(input.epicRef);

  if (route.kind === "foreign") {
    return foreignTrackerBrief(input.epicRef, now, start, query);
  }

  const resolved = requireIndexedEpic(ctx.db, input.epicRef, route);
  const { tracker } = resolved;
  const epic: PremortemEpicView = {
    itemId: resolved.itemId,
    key: resolved.key,
    title: resolved.title,
    ...(tracker.id === "jira" ? {} : { tracker: tracker.id }),
  };

  const childCount = childCountsFor(ctx.db, [epic.itemId]).get(epic.itemId) ?? 0;
  const derivedServices = affectedServicesForEpic(ctx.db, epic.itemId);
  const services = overrides.length > 0 ? overrides : derivedServices;

  // One translation, two consumers (incident coupling + the watcher proposals). `undefined` here
  // means no resolver was wired at all, which the two consumers report differently: incident
  // coupling degrades to a named gap, and no watcher is proposed.
  const configIdFor =
    ctx.resolveServiceId === undefined
      ? undefined
      : makeConfigServiceIdResolver(ctx.resolveServiceId);

  const gaps: GapNote[] = [];
  let cohort: CohortResult = emptyCohort();
  let risks: Risk[] = [];
  let themes: PremortemTheme[] = [];
  let watchers: WatcherProposal[] = [];

  if (services.length === 0) {
    gaps.push(noAffectedServicesGap(tracker, epic.key, childCount));
  } else {
    // Watcher proposals are a function of the TARGET's affected services, NOT of the cohort:
    // an epic with no comparable history still has services worth watching. They used to sit
    // inside the `cohort.members.length > 0` branch, so a first-of-its-kind epic — exactly the
    // one whose risks are least knowable from history — silently got no proposal and no
    // `--repropose`, while the docs promised one watcher per affected service unconditionally.
    //
    // `--repropose` (Task 5): clear THIS epic's tombstones BEFORE the proposal path runs, so a
    // deliberately-deleted watcher is created fresh (paused) instead of staying `suppressed`.
    // Scoped to `epic.itemId` — never a global clear.
    const proposed = buildWatcherProposals(ctx, {
      epicItemId: epic.itemId,
      services,
      now,
      configIdFor,
      repropose: input.repropose === true,
    });
    watchers = proposed.watchers;
    if (proposed.gap !== undefined) {
      gaps.push(proposed.gap);
    }

    cohort = selectCohort(ctx.db, services, {
      tracker,
      maxCandidateScan: DEFAULT_MAX_CANDIDATE_SCAN,
      maxCohortSize: DEFAULT_MAX_COHORT_SIZE,
      excludeItemId: epic.itemId,
    });

    if (cohort.members.length === 0) {
      // No project-based fallback cohort — a named gap, never a silent
      // substitute comparing unrelated work.
      gaps.push({
        category: "missing_entity_type",
        detail:
          `No past ${tracker.epicNoun}s touching ${services.join(", ")} closed in the indexed window ` +
          `(${String(cohort.scannedCount)} candidate ${tracker.epicNoun}(s) scanned).`,
        remediation:
          `Widen history with \`${tracker.reindexHint}\`, or check ` +
          "that `--service` names match real repos.",
      });
    } else {
      const analysed = analyseCohort(ctx.db, {
        tracker,
        cohort,
        services,
        childCount,
        targetCreatedAtMs: resolved.createdAtMs,
        epicRef: input.epicRef,
        now,
        configIdFor,
      });
      risks = analysed.risks;
      themes = analysed.themes;
      gaps.push(...analysed.gaps);
    }
  }

  if (tracker.id === "azure_devops")
    gaps.push(...azureGaps(ctx.db, { tickets: true, pullRequests: true }));
  pushUnconditionalGaps(gaps, tracker);

  return {
    kind: "premortem",
    agentVersion: 1,
    generatedAt: now,
    latencyMs: Math.round(performance.now() - start),
    gaps,
    query,
    epic,
    services,
    cohort,
    risks,
    themes,
    watchers,
  };
}

/**
 * The pre-mortem brief for one epic, as a Promise.
 *
 * Every step of {@link buildPremortemBrief} is synchronous, but this entry point keeps the
 * Promise contract its callers consume — including a REJECTION for an epic that is not indexed.
 * `Promise.try` runs the builder synchronously, exactly as the former `async` declaration did,
 * and still turns a throw into that rejection instead of letting it escape synchronously.
 */
export function runPremortem(
  input: PremortemInput,
  ctx: PremortemContext,
): Promise<PremortemBrief> {
  return Promise.try(() => buildPremortemBrief(input, ctx));
}

export function emitPremortemBrief(
  input: PremortemInput,
  ctx: PremortemContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "premortem.briefReady",
    briefErrorMethod: "premortem.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runPremortem(input, ctx),
  });
}
