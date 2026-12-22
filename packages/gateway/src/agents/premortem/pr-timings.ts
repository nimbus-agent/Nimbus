/** How long the pull requests of a cohort, and of its repos, took to be reviewed and merged. */

import type { Database } from "bun:sqlite";
import type { CohortResult } from "../../premortem/cohort.ts";
import type { EpicTracker } from "../../premortem/epic-tracker.ts";
import { median } from "../../premortem/median.ts";

type PrDurationRow = { opened_at_ms: number; merged_at: number };

function toDurations(rows: readonly PrDurationRow[]): number[] {
  return rows.map((r) => r.merged_at - r.opened_at_ms).filter((d) => d >= 0);
}

/**
 * The service vocabulary this whole module compares against.
 *
 * `services` come from `epic-services.ts`, which reads the PR GRAPH ENTITY's
 * `metadata.repo` — and `graph-populator/entities.ts` fills that from the item's
 * `repo ?? project` (`repoPathFromMetadata`). So the population every query
 * here selects must be derived the same way. Every current PR writer emits the
 * canonical `metadata.repo` (GitLab merge-request items too since index lane A1, which
 * also keeps `metadata.project`), but rows written before A1 carry only `project`.
 * Matching only `$.repo` selected zero of those GitLab rows, so a GitLab epic built a cohort fine and
 * the brief then denied the very merge requests the cohort was selected with
 * ("No pull requests were found for this cohort"). Two derivations of one
 * vocabulary is the defect; this is the single one.
 */
const PR_REPO_SQL =
  "COALESCE(json_extract(#.metadata, '$.repo'), json_extract(#.metadata, '$.project'))";

/** `PR_REPO_SQL` bound to a table alias. The alias is a compile-time literal, never caller data (I9). */
function prRepoExpr(alias: "pr_item" | "item"): string {
  return PR_REPO_SQL.replaceAll("#", alias);
}

/**
 * The shared epic → child (`parent_key`, own-service) → `graph_entity`
 * (`issue`) → `resolves` edge → `graph_entity` (`pr`) → `item` traversal
 * `affectedServicesForEpic` established, extended one hop further to the PR's
 * own `item` row. `repoPlaceholders` restricts to `services` (the SAME set
 * `repoPrDurations` filters on below) so the cohort and repo populations are
 * actually comparable, not "every PR any cohort child happens to touch, in
 * any repo, vs. only these repos".
 */
function cohortPrJoinSql(
  tracker: EpicTracker,
  epicPlaceholders: string,
  repoPlaceholders: string,
): string {
  return `FROM item epic
         JOIN item child ON json_valid(child.metadata)
                          AND ${tracker.childOfSql("child", "epic")}
                          AND child.service = epic.service
                          AND child.id <> epic.id
         JOIN graph_entity child_ent ON child_ent.type = 'issue'
                                      AND child_ent.external_id = child.id
         JOIN graph_relation res     ON res.to_id = child_ent.id AND res.type = 'resolves'
         JOIN graph_entity pr_ent    ON pr_ent.id = res.from_id AND pr_ent.type = 'pr'
         JOIN item pr_item           ON pr_item.id = pr_ent.external_id
        WHERE epic.id IN (${epicPlaceholders})
          AND json_valid(pr_item.metadata)
          AND ${prRepoExpr("pr_item")} IN (${repoPlaceholders})`;
}

type CohortPrTiming = {
  id: string;
  service: string;
  opened_at_ms: number | null;
  merged_at: number | null;
  /** `json_extract` of `$.merged`: `1` for a merged PR, `0` for an open/closed one, `null` when unknown. */
  merged: number | null;
};

/**
 * Every PR linked to the cohort's own children in `services`, regardless of
 * whether it carries timing metadata — the discriminator between "no PRs at
 * all" and "PRs exist, but no connector recorded when they opened".
 */
function cohortPrTimings(
  db: Database,
  tracker: EpicTracker,
  epicItemIds: readonly string[],
  services: readonly string[],
): CohortPrTiming[] {
  if (epicItemIds.length === 0 || services.length === 0) {
    return [];
  }
  const epicPlaceholders = epicItemIds.map(() => "?").join(", ");
  const servicePlaceholders = services.map(() => "?").join(", ");
  return db
    .query(
      `SELECT DISTINCT pr_item.id AS id,
              pr_item.service AS service,
              json_extract(pr_item.metadata, '$.opened_at_ms') AS opened_at_ms,
              json_extract(pr_item.metadata, '$.merged_at')    AS merged_at,
              json_extract(pr_item.metadata, '$.merged')       AS merged
         ${cohortPrJoinSql(tracker, epicPlaceholders, servicePlaceholders)}`,
    )
    .all(...epicItemIds, ...services) as CohortPrTiming[];
}

/** The repo-wide baseline over the same services, merged within the window `reviewDragMedians` derives. */
function repoPrDurations(
  db: Database,
  services: readonly string[],
  windowFromMs: number,
  windowToMs: number,
): number[] {
  if (services.length === 0) {
    return [];
  }
  const placeholders = services.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT json_extract(metadata, '$.opened_at_ms') AS opened_at_ms,
              json_extract(metadata, '$.merged_at')    AS merged_at
         FROM item
        WHERE type = 'pr'
          AND json_valid(metadata)
          AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.bot_pr') IS NULL ELSE 1 END
          AND ${prRepoExpr("item")} IN (${placeholders})
          AND json_extract(metadata, '$.opened_at_ms') IS NOT NULL
          AND json_extract(metadata, '$.merged_at') IS NOT NULL AND json_extract(metadata, '$.merged_at') BETWEEN ? AND ?`,
    )
    .all(...services, windowFromMs, windowToMs) as Array<{
    opened_at_ms: number;
    merged_at: number;
  }>;
  return toDurations(rows);
}

/**
 * The forges (`item.service`) of MERGED baseline PRs in `services` that `repoPrDurations` drops for
 * lacking `opened_at_ms` or `merged_at` — so the left-out disclosure names a forge whose PRs are
 * missing only from the repo-wide baseline, not just those seen among the cohort's own PRs.
 *
 * The window cannot be `merged_at BETWEEN` (that is the very field a Bitbucket row lacks), so it is
 * the merge time where one exists, else `modified_at` — the same last-touch fallback the
 * changelog's non-GitHub merged count uses. Restricted to `merged = 1`: an open PR is not part of a
 * merge-time median at all, so it is not "left out" of one.
 */
function repoForgesMissingTiming(
  db: Database,
  services: readonly string[],
  windowFromMs: number,
  windowToMs: number,
): string[] {
  if (services.length === 0) {
    return [];
  }
  const placeholders = services.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT DISTINCT service
         FROM item
        WHERE type = 'pr'
          AND json_valid(metadata)
          AND ${prRepoExpr("item")} IN (${placeholders})
          AND json_extract(metadata, '$.merged') = 1
          AND (json_extract(metadata, '$.opened_at_ms') IS NULL
               OR json_extract(metadata, '$.merged_at') IS NULL)
          AND COALESCE(json_extract(metadata, '$.merged_at'), modified_at) BETWEEN ? AND ?`,
    )
    .all(...services, windowFromMs, windowToMs) as Array<{ service: string }>;
  return rows.map((r) => r.service);
}

export function reviewDragMedians(
  db: Database,
  tracker: EpicTracker,
  cohort: CohortResult,
  services: readonly string[],
  nowMs: number,
): {
  reviewDragMedianMs: number | null;
  repoReviewMedianMs: number | null;
  forgesMissingTiming: string[];
} {
  const epicItemIds = cohort.members.map((m) => m.itemId);
  const timings = cohortPrTimings(db, tracker, epicItemIds, services);
  const forgesMissingTiming = [
    ...new Set(
      timings.filter((t) => t.opened_at_ms === null || t.merged_at === null).map((t) => t.service),
    ),
  ].sort((a, b) => a.localeCompare(b));
  const timed = timings.filter(
    (t): t is CohortPrTiming & { opened_at_ms: number; merged_at: number } =>
      t.opened_at_ms !== null && t.merged_at !== null,
  );

  if (timed.length === 0) {
    // Pass null for EITHER median when the cohort has no fully-timed PRs —
    // there is nothing to compare a repo baseline against either.
    // `timings.length > 0` here means real linked PRs exist but none carry
    // BOTH `opened_at_ms` and `merged_at` — the discriminator `computeRisks`
    // needs to name that actual, checked fact, not "no pull requests were
    // found" when pull requests plainly were, and not a claim about which
    // SPECIFIC field is missing (a PR can be missing either one, or both).
    return {
      reviewDragMedianMs: null,
      repoReviewMedianMs: null,
      forgesMissingTiming,
    };
  }

  // The window is derived from the COHORT'S OWN PR merge times, not from
  // epic resolution dates: a PR merges DURING its epic's life, so a window
  // anchored on `oldestResolvedAtMs` (the OLDEST cohort epic's own close
  // date) systematically excludes a normally-ordered PR that merged before
  // its OWN epic resolved — the exact defect this replaced. Anchoring on the
  // cohort's own merge times instead guarantees they are always inside the
  // window they are being compared against, for any resolution/merge
  // ordering.
  const windowFromMs = Math.min(...timed.map((t) => t.merged_at));
  const repoDurations = repoPrDurations(db, services, windowFromMs, nowMs);
  // Measured: a PR is "left out of both medians" whether it was dropped from the cohort's or the
  // baseline's, so name the forges of both. The cohort side counts only MERGED untimed PRs, the
  // same `merged = 1` restriction `repoForgesMissingTiming` applies: an open PR is not part of a
  // merge-time median at all, so it is not "left out" of one. (The unmeasured branch above keeps
  // every untimed PR — there it explains why NOTHING could be measured.)
  const cohortLeftOut = timings
    .filter((t) => t.merged === 1 && (t.opened_at_ms === null || t.merged_at === null))
    .map((t) => t.service);
  const leftOutForges = [
    ...new Set([...cohortLeftOut, ...repoForgesMissingTiming(db, services, windowFromMs, nowMs)]),
  ].sort((a, b) => a.localeCompare(b));
  return {
    reviewDragMedianMs: median(toDurations(timed)),
    repoReviewMedianMs: median(repoDurations),
    forgesMissingTiming: leftOutForges,
  };
}
