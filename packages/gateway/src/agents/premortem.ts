import type { Database } from "bun:sqlite";

import type { ServiceIdentityResolver } from "../metrics/service-identity.ts";
import {
  type CohortCandidate,
  type CohortResult,
  childCountsFor,
  selectCohort,
} from "../premortem/cohort.ts";
import { affectedServicesForEpic } from "../premortem/epic-services.ts";
import { type EpicTracker, JIRA_TRACKER, LINEAR_TRACKER } from "../premortem/epic-tracker.ts";
import { resolveLinearProject } from "../premortem/linear-project-ref.ts";
import { median } from "../premortem/median.ts";
import { computeRisks, type Risk } from "../premortem/risks.ts";
import { mayBeUnminedLinearProjects } from "../premortem/theme-discover.ts";
import { type PremortemTheme, themesForServices } from "../premortem/theme-store.ts";
import {
  clearProposalTombstones,
  proposeWatchers,
  type ResolveConfigServiceId,
  type WatcherProposal,
} from "../premortem/watcher-proposals.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import type { GapNote } from "./_lib/findings.ts";
import type { PremortemBrief, PremortemEpicView, PremortemInput } from "./_lib/premortem-types.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

export type PremortemContext = {
  db: Database;
  notify: (method: string, params: unknown) => void;
  sessionId: string;
  runner?: SynthesisRunner;
  /**
   * Resolved by the caller from `[metrics.dora.<id>]` / `[ci.service.<id>]`
   * (`buildServiceIdentityResolver(loadServiceConfigsOrDegrade(...))`,
   * mirroring `platform/assemble.ts`'s own wiring) so this module keeps no
   * config-file dependency, matching `decisions.ts`'s `defaultMinConfidence`.
   * Absent (or a repo that resolves to nothing) means incident coupling is
   * reported as a named gap, never a fabricated `0` — see
   * `countIncidentCoupledEpics`.
   */
  resolveServiceId?: ServiceIdentityResolver;
};

const DEFAULT_MAX_CANDIDATE_SCAN = 200;
const DEFAULT_MAX_COHORT_SIZE = 10;
const DAY_MS = 86_400_000;
/** Below this span of cohort history, the honesty rule 1 gap fires. Judgment call, not a spec number. */
const HISTORY_SPAN_SHORT_MS = 180 * DAY_MS;

/**
 * Where a reference points. "PROJ-120" and "jira:PROJ-120" are a Jira epic; "linear:<ref>" (the slug
 * id, the project URL, the UUID or the exact name) and a bare `https://linear.app/...` URL are a
 * Linear project; any OTHER prefix names a tracker pre-mortem does not cover, which the foreign
 * branch in `buildPremortemBrief` recognizes from the prefix alone and never touches the database for.
 */
type EpicRefRoute =
  | { readonly kind: "jira"; readonly key: string }
  | { readonly kind: "linear"; readonly key: string }
  | { readonly kind: "foreign"; readonly prefix: string };

const LINEAR_URL_RE = /^https?:\/\/(?:[a-z0-9-]+\.)?linear\.app(?:[/?#]|$)/i;

function routeEpicRef(ref: string): EpicRefRoute {
  if (LINEAR_URL_RE.test(ref)) {
    return { kind: "linear", key: ref };
  }
  const idx = ref.indexOf(":");
  if (idx === -1) return { kind: "jira", key: ref };
  const prefix = ref.slice(0, idx);
  const key = ref.slice(idx + 1);
  const lowered = prefix.toLowerCase();
  if (lowered === "jira") return { kind: "jira", key };
  if (lowered === "linear") return { kind: "linear", key };
  return { kind: "foreign", prefix };
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

type RawJiraItemRow = {
  id: string;
  external_id: string;
  title: string;
  issue_type: string | null;
  created_at_ms: number | null;
};

/**
 * Looks up ANY Jira item at `key`, regardless of its issue type — a single
 * query the caller then interprets, so a genuinely-absent key ("not found")
 * and an indexed-but-wrong-type key (e.g. a renamed or localized `issue_type`
 * such as `Épica`) can be told apart and reported with the cause actually
 * checked, rather than both collapsing into the same false "not found" claim.
 */
// lane-census: scope=issue service=jira
function lookupJiraItem(db: Database, key: string): RawJiraItemRow | null {
  return db
    .query(
      `SELECT id, external_id, title,
              CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.issue_type') END AS issue_type,
              CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.created_at_ms') END AS created_at_ms
         FROM item
        WHERE service = 'jira' AND external_id = ?`,
    )
    .get(key) as RawJiraItemRow | null;
}

type PrDurationRow = { opened_at_ms: number; merged_at: number };

function toDurations(rows: readonly PrDurationRow[]): number[] {
  return rows.map((r) => r.merged_at - r.opened_at_ms).filter((d) => d >= 0);
}

/**
 * The service vocabulary this whole module compares against.
 *
 * `services` come from `epic-services.ts`, which reads the PR GRAPH ENTITY's
 * `metadata.repo` — and `graph-populator.ts` fills that from the item's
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

function reviewDragMedians(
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

/**
 * A cohort service (a PR repo, e.g. `acme/billing-api` — `affectedServicesForEpic`'s
 * vocabulary) is NOT the vocabulary `graph-populator.ts`'s `correlates_with`
 * edge is keyed on: a deployment's `metadata.affectedService` is a DORA
 * `[ci.service.<id>]` CONFIG id (`buildServiceIdentityResolver`), an
 * independently-chosen label, not necessarily the repo's own name. Translates
 * a repo through the SAME resolver `platform/assemble.ts` threads into the
 * graph populator, by asking it to resolve a synthetic non-deployment item
 * carrying `metadata.repo` (the one field `repoMetadataMatchesUrn` matches
 * for every provider a repo URN can name). `type: "pr"` (anything but
 * `"deployment"`) skips `deploymentBindingResolution`'s environment gate
 * entirely — irrelevant here, since we are matching identity, not filtering
 * deploy environments.
 */
function repoToConfigServiceId(
  resolveServiceId: ServiceIdentityResolver,
  repo: string,
): string | null {
  const resolution = resolveServiceId({ service: "unknown", type: "pr", metadata: { repo } });
  return resolution.kind === "bound" ? resolution.serviceId : null;
}

/**
 * ONE memoized repo → config-id translation, shared by every consumer in this
 * module: the incident-coupling query below and the watcher proposals in
 * `buildPremortemBrief`.
 *
 * Sharing it is the fix for a real bug, not tidiness. The two paths used to
 * disagree — incident coupling translated the repo, the watcher proposal wrote
 * the raw repo path into `filter.service` — and the result was a watcher that
 * could never fire once armed, while the brief beside it reported a correctly
 * translated coupling rate. One function, one vocabulary, no room for the two
 * to drift again.
 *
 * `null` (never `undefined`) for an unresolvable repo, so the memo can cache
 * the negative answer without `has`/`get` ambiguity.
 */
function makeConfigServiceIdResolver(
  resolveServiceId: ServiceIdentityResolver,
): ResolveConfigServiceId {
  const cache = new Map<string, string | null>();
  return (repo: string): string | null => {
    const cached = cache.get(repo);
    if (cached !== undefined) {
      return cached;
    }
    const resolved = repoToConfigServiceId(resolveServiceId, repo);
    cache.set(repo, resolved);
    return resolved;
  };
}

/**
 * `coupled` — cohort epics having an incident `correlates_with` a deploy of
 * one of THAT epic's own services, during THAT epic's own window
 * (`createdAtMs` .. `resolvedAtMs`). `measured` — how many cohort members
 * were ACTUALLY queried (a resolvable service AND a usable window). Reuses
 * the `correlates_with` edge `graph/graph-populator.ts`'s
 * `syncTimelineEventGraph` already writes (deployment --correlates_with-->
 * incident, keyed on `metadata.affectedService`) — no second correlation
 * rule.
 *
 * Returns `null` — never a fabricated `0` — when `measured` would be `0`:
 * either no `resolveServiceId` was supplied, no cohort repo translates to a
 * configured DORA service id, or every resolvable member lacks
 * `createdAtMs`. All three collapse to the same fact — nothing in this
 * cohort could actually be checked — and the caller (`risks.ts`) must
 * denominate any rate on `measured`, NEVER on the full cohort: a member that
 * was skipped (no `createdAtMs`, or no resolvable service) was never
 * queried, so it must not count toward "how many epics this was compared
 * against" any more than it should count toward a fabricated numerator. A
 * single-instant `resolvedAtMs .. resolvedAtMs` window (the old fallback for
 * a missing `createdAtMs`) can only ever silently fail to match, or worse,
 * coincidentally match a deploy landing at that exact millisecond — neither
 * reflects a real "epic's window" — so such a member is skipped, not queried.
 */
function countIncidentCoupledEpics(
  db: Database,
  members: readonly CohortCandidate[],
  configIdFor: ResolveConfigServiceId | undefined,
): { coupled: number; measured: number } | null {
  if (configIdFor === undefined) {
    return null;
  }

  const configIdsFor = (member: CohortCandidate): string[] =>
    member.services.map(configIdFor).filter((id): id is string => id !== null);

  let coupled = 0;
  let measured = 0;
  for (const member of members) {
    // A single-instant `resolvedAtMs .. resolvedAtMs` window can only ever
    // silently fail to match (or, worse, coincidentally match a deploy
    // landing at that exact millisecond) — neither reflects a real "epic's
    // window", so a member with no `createdAtMs` is skipped, not queried.
    if (member.createdAtMs === null) {
      continue;
    }
    const configIds = configIdsFor(member);
    if (configIds.length === 0) {
      continue;
    }
    measured++;
    const placeholders = configIds.map(() => "?").join(", ");
    const row = db
      .query(
        `SELECT 1
           FROM graph_entity dep
           JOIN graph_relation rel ON rel.from_id = dep.id AND rel.type = 'correlates_with'
           JOIN graph_entity inc  ON inc.id = rel.to_id AND inc.type = 'incident'
          WHERE dep.type = 'deployment'
            AND json_valid(dep.metadata)
            AND json_extract(dep.metadata, '$.affectedService') IN (${placeholders})
            AND json_extract(dep.metadata, '$.occurredAt') BETWEEN ? AND ?
          LIMIT 1`,
      )
      .get(...configIds, member.createdAtMs, member.resolvedAtMs);
    if (row !== null) {
      coupled++;
    }
  }
  return measured === 0 ? null : { coupled, measured };
}

/** Honesty rule 2: rows with `body_complete = 0`, over the cohort's own member items. */
function cohortBodyTruncation(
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

function foreignTrackerDetail(epicRef: string): string {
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
function pushUnconditionalGaps(gaps: GapNote[], tracker: EpicTracker | null): void {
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
function unmappedWatcherServicesGap(unmapped: readonly string[], hasResolver: boolean): GapNote {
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

function emptyCohort(): CohortResult {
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
function buildWatcherProposals(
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
function foreignTrackerBrief(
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

/**
 * Resolve an epic key to its indexed Jira row, or throw explaining exactly which check
 * failed.
 *
 * The two failures are deliberately distinct. A missing row is "not found". A row of the
 * wrong type is NOT — an item exists at this key, and saying "not found" would assert a
 * cause that is not true. `jira-sync.ts` stores the raw Jira issue-type name verbatim
 * (admins rename types, non-English instances localize them), so the message states what
 * was checked rather than guessing why.
 *
 * Split out of {@link buildPremortemBrief} to bring it under the cognitive-complexity gate
 * (Sonar `S3776`); it is also a coherent step on its own — resolve, or refuse with a
 * reason.
 */
function requireIndexedJiraEpic(
  db: PremortemContext["db"],
  epicRef: string,
  key: string,
): NonNullable<ReturnType<typeof lookupJiraItem>> {
  const rawRow = lookupJiraItem(db, key);
  if (rawRow === null) {
    throw new Error(`pre-mortem: '${epicRef}' was not found in the local Jira index`);
  }
  if (rawRow.issue_type !== "Epic") {
    const typeDesc =
      rawRow.issue_type === null ? "no recorded issue type" : `type \`${rawRow.issue_type}\``;
    throw new Error(
      `pre-mortem: '${epicRef}' is indexed with ${typeDesc}, not the literal Jira type ` +
        "`Epic` pre-mortem requires (a renamed or localized type name is not recognized)",
    );
  }
  return rawRow;
}

/** The epic a brief is about, whichever tracker it came from. */
type ResolvedEpic = {
  readonly tracker: EpicTracker;
  readonly itemId: string;
  /** The human reference (a Jira key, or a Linear slug id / name); never a Linear UUID. */
  readonly key: string;
  readonly title: string;
  readonly createdAtMs: number | null;
};

/**
 * Resolves the route to ONE indexed epic or throws a clear error (never an empty brief): a Jira key
 * through {@link requireIndexedJiraEpic}, a Linear reference through `resolveLinearProject`.
 */
function requireIndexedEpic(
  db: PremortemContext["db"],
  epicRef: string,
  route: { readonly kind: "jira" | "linear"; readonly key: string },
): ResolvedEpic {
  if (route.kind === "linear") {
    const project = resolveLinearProject(db, epicRef, route.key);
    return {
      tracker: LINEAR_TRACKER,
      itemId: project.itemId,
      key: project.displayKey,
      title: project.title,
      createdAtMs: project.createdAtMs,
    };
  }
  const row = requireIndexedJiraEpic(db, epicRef, route.key);
  return {
    tracker: JIRA_TRACKER,
    itemId: row.id,
    key: row.external_id,
    title: row.title,
    createdAtMs: row.created_at_ms,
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
function noAffectedServicesGap(tracker: EpicTracker, epicKey: string, childCount: number): GapNote {
  return {
    category: "missing_relation_emit",
    detail:
      childCount === 0
        ? noChildrenDetail(tracker, epicKey)
        : noChildrenWithPrsDetail(tracker, epicKey, childCount),
    remediation: "Pass `--service <repo>`, or re-run once child PRs land.",
  };
}

const UNMINED_REFRESH_CAVEAT =
  "`--refresh` mines only projects updated after the theme pass's watermark.";

function unminedProjectsGap(n: number): GapNote {
  return {
    category: "missing_connector",
    detail:
      `Up to ${String(n)} closed Linear project(s) may not have been mined for themes: each was ` +
      "last updated at or before the theme pass's watermark and has no theme evidence, which is " +
      `also what a project that was mined and produced no theme looks like. ${UNMINED_REFRESH_CAVEAT}`,
  };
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
  // An UPPER BOUND, never a claim: the theme pass has one global watermark, so a closed Linear project
  // last updated before it is not reached by `--refresh`, and the pass leaves no trace of a project it
  // examined that yielded no theme.
  const unmined = args.tracker.id === "linear" ? mayBeUnminedLinearProjects(db) : 0;
  if (unmined > 0) {
    gaps.push(unminedProjectsGap(unmined));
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
        (unmined > 0 ? ` ${UNMINED_REFRESH_CAVEAT}` : ""),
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
    ...(tracker.id === "linear" ? { tracker: "linear" as const } : {}),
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
