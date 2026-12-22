/** The "## Gaps" notes of a pre-mortem brief: what the index could not tell it. */

import type { Database } from "bun:sqlite";
import type { EpicTracker } from "../../premortem/epic-tracker.ts";
import type { GapNote } from "../_lib/findings.ts";

/** Honesty rule 2: rows with `body_complete = 0`, over the cohort's own member items. */
export function cohortBodyTruncation(
  db: Database,
  itemIds: readonly string[],
): { total: number; truncated: number } {
  if (itemIds.length === 0) {
    return { total: 0, truncated: 0 };
  }
  const placeholders = itemIds.map(() => "?").join(", ");
  const row = db
    .query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN body_complete = 0 THEN 1 ELSE 0 END), 0) AS truncated
         FROM item
        WHERE id IN (${placeholders})`,
    )
    .get(...itemIds) as { total: number; truncated: number };
  return row;
}

export function foreignTrackerDetail(epicRef: string): string {
  return (
    `\`${epicRef}\` is not a supported tracker reference — pre-mortem covers Jira epics and ` +
    "Linear projects (`PROJ-120`, `linear:<project>`)."
  );
}

function noChildrenDetail(tracker: EpicTracker, epicKey: string): string {
  if (tracker.id === "linear") {
    return (
      `\`${epicKey}\` has no issues assigned to it in the index (Linear indexes issues updated in ` +
      `the last 30 days on a first sync; \`${tracker.reindexHint}\` widens that) — pass ` +
      "`--service`, or re-run once issues and their pull requests are indexed."
    );
  }
  return (
    `\`${epicKey}\` has no \`parent_key\` children in the index. This looks like a ` +
    "company-managed Jira project (`parent_key` is only populated for team-managed projects) " +
    "— pass `--service`, or re-run once child PRs land."
  );
}

function noChildrenWithPrsDetail(
  tracker: EpicTracker,
  epicKey: string,
  childCount: number,
): string {
  if (tracker.id === "linear") {
    return (
      `\`${epicKey}\` has ${String(childCount)} issue(s), but none resolve to a merged pull ` +
      "request yet, so no affected service could be derived. An issue reaches a pull request only " +
      "when the pull request's title or opening text names the issue identifier (for example " +
      "ENG-123) and the pull request was indexed after the issue (`nimbus index regraph` re-links " +
      "earlier ones) — pass `--service`, or re-run once child PRs land."
    );
  }
  return (
    `\`${epicKey}\` has ${String(childCount)} child item(s), but none resolve to a merged ` +
    "pull request yet, so no affected service could be derived — pass `--service`, or re-run " +
    "once child PRs land."
  );
}

/** The always-on "what this brief covers" statement; `null` is the foreign-tracker brief. */
function coverageStatement(tracker: EpicTracker | null): string {
  if (tracker === null) {
    return (
      "Pre-mortem covers Jira epics and Linear projects only; no other tracker is read for this " +
      "brief."
    );
  }
  if (tracker.id === "linear") {
    return (
      "Pre-mortem compares a Linear project only with other Linear projects. A project's issues " +
      "reach pull requests only when a pull request's title or opening text names the issue " +
      "identifier (for example ENG-123) and the pull request was indexed after the issue; team " +
      "keys of one letter, or lower-case identifiers, are not matched, and an identifier that " +
      "also exists in Jira can attach to the wrong tracker. Issues older than the sync window " +
      "are not indexed unless widened. Cycle time runs from the project's creation, not its " +
      "start date. Themes are keyed by repository and may come from either tracker's closed " +
      "work; cohort rates never blend trackers. Projects are listed whole every 30 minutes; a " +
      "capped listing (over 1,000 projects) indexes only part."
    );
  }
  return (
    "Pre-mortem for a Jira epic traces only `parent_key`-linked children, which Jira populates " +
    "on team-managed projects only; a company-managed project's children cannot be traced the " +
    "same way, and a Jira epic is compared only with other Jira epics."
  );
}

/**
 * The four honesty rules, plus the two B2-specific statements, all
 * unconditional — pushed on EVERY brief regardless of which branch above
 * produced it, mirroring `ownership.ts`'s own unconditional authorship-limit
 * note (always the last push in its `buildGaps`, reached from every branch).
 */
export function pushUnconditionalGaps(gaps: GapNote[], tracker: EpicTracker | null): void {
  gaps.push(
    {
      category: "missing_relation_emit",
      detail:
        '"Comparable" means these epics touched some of the same services. It does not mean ' +
        "they were architecturally or organisationally similar, and these are correlations, " +
        "not causes.",
    },
    {
      category: "missing_connector",
      detail:
        "Theme confidence tops out at 0.86, not 1.0: no connector indexes ticket comments, so " +
        `a blocker argued out entirely in a ${tracker?.id === "linear" ? "Linear" : "Jira"} comment ` +
        "thread is invisible to theme extraction.",
    },
    {
      category: "missing_connector",
      detail: coverageStatement(tracker),
    },
    {
      category: "missing_relation_emit",
      detail:
        "Deploy failure is a watcher condition kind, not one of the five risks above: no " +
        "deploy-failure risk is computed, so nothing is reported about deploy outcomes in this " +
        "brief. The paused deploy-failure watcher proposed beside each incident watcher matches " +
        "only deployments a CI job annotated through `POST /v1/deployments` for a configured " +
        "service (`deployment.annotate` over local IPC maps no service, so it matches no " +
        "service-scoped watcher); a deploy that only a connector indexed (Vercel, Prefect) " +
        "records no `metadata.conclusion` and matches nothing.",
    },
  );
}

/**
 * The affected services that resolve to no configured deployment-service id,
 * reported as a named gap rather than silently proposing nothing.
 *
 * Two distinct causes, told apart rather than hedged: no resolver at all
 * (nothing configured / no config dir) versus a configured map that does not
 * claim these particular repos. Falling back to the repo path instead — the
 * previous behaviour — wrote a watcher whose `filter.service` the engine
 * matches against `item.service`, always `pagerduty` for an incident, so it
 * could never fire once armed. A watcher that cannot fire is worse than none:
 * the reader arms it and believes they are covered.
 */
export function unmappedWatcherServicesGap(
  unmapped: readonly string[],
  hasResolver: boolean,
): GapNote {
  const list = unmapped.join(", ");
  return {
    category: "missing_relation_emit",
    detail: hasResolver
      ? `No incident or deploy-failure watcher was proposed for ${list}: no \`[metrics.dora.<id>]\` / ` +
        "`[ci.service.<id>]` block claims that repo, and a watcher scoped to an unmapped " +
        "service would match no incident or deployment once armed."
      : `No incident or deploy-failure watcher was proposed for ${list}: no deployment-service mapping ` +
        "(`[metrics.dora.<id>]` / `[ci.service.<id>]`) is configured at all, and an incident " +
        "watcher is scoped by the configured service id an incident resolves to.",
    remediation:
      "Add a `[ci.service.<id>]` block whose `repos` names this repository, then re-run.",
  };
}

/**
 * The gap raised when no affected service could be derived and none was passed.
 *
 * Two distinct causes, never conflated: an epic with NO children at all is almost always a
 * company-managed Jira project (`parent_key` is populated only for team-managed ones), while
 * an epic WITH children but no merged PRs among them is simply early. Split out of
 * {@link buildPremortemBrief} with {@link analyseCohort} to bring it under the
 * cognitive-complexity gate (Sonar `S3776`).
 */
export function noAffectedServicesGap(
  tracker: EpicTracker,
  epicKey: string,
  childCount: number,
): GapNote {
  return {
    category: "missing_relation_emit",
    detail:
      childCount === 0
        ? noChildrenDetail(tracker, epicKey)
        : noChildrenWithPrsDetail(tracker, epicKey, childCount),
    remediation: "Pass `--service <repo>`, or re-run once child PRs land.",
  };
}

export const UNMINED_REFRESH_CAVEAT =
  "`--refresh` mines only projects updated after the theme pass's watermark.";

export function unminedProjectsGap(n: number): GapNote {
  return {
    category: "missing_connector",
    detail:
      `Up to ${String(n)} closed Linear project(s) may not have been mined for themes: each was ` +
      "last updated at or before the theme pass's watermark and has no theme evidence, which is " +
      `also what a project that was mined and produced no theme looks like. ${UNMINED_REFRESH_CAVEAT}`,
  };
}
