/**
 * Every deployment that could matter to an incident: those of its service, and those of the services it directly
 * depends on, that started in the window before the alert. Each comes with the reasons known at the time; what
 * happened to it later is worked out when the list is shown (`incident/record-candidates.ts`).
 */

import type { Database } from "bun:sqlite";
import {
  type LinkedChange,
  selectChangesForDeployments,
  selectCiRunForDeployment,
} from "../../agents/_lib/deployment-links.ts";
import {
  selectDeploymentsBetween,
  selectLastDeploymentBefore,
} from "../../agents/_lib/oncall-queries.ts";
import { distinctPrServiceColumns, type ServiceConfig } from "../../metrics/dora-config.ts";
import { reasonsFor } from "../candidate-reasons.ts";
import type { CandidateList, ChangeCandidate, GapNote } from "../incident-record-types.ts";
import { selectNewErrors } from "../new-errors.ts";
import { sameRevision } from "../same-revision.ts";
import { codeUnitCompare, gap } from "./caps.ts";
import { ciViewOf, deploymentViewOf, MINUTE_MS, prViewOf } from "./change-views.ts";

/** Of the service itself, and again of its dependencies together. */
export const CANDIDATES_PER_GROUP = 5;
const ERRORS_PER_CANDIDATE = 3;
/** The same commit within this time is one rollout reported in parts (regions, a matrix), not a second one. */
const ROLLOUT_MS = 10 * MINUTE_MS;

export type CandidatesInput = {
  readonly cfg: ServiceConfig;
  readonly configs: ReadonlyMap<string, ServiceConfig>;
  readonly triggerItemId: string;
  readonly openedAtMs: number;
};

type Row = ReturnType<typeof selectDeploymentsBetween>["rows"][number];

/** One deployment, and all that its service deployed in the window, as far as it was read (newest first). */
type Found = {
  readonly cfg: ServiceConfig;
  readonly row: Row;
  readonly siblings: readonly Row[];
};

type Deployed = { readonly found: readonly Found[]; readonly total: number };

function deployedBy(db: Database, cfg: ServiceConfig, input: CandidatesInput): Deployed {
  const { rows, total } = selectDeploymentsBetween(db, [cfg.serviceId], cfg.deployEnvironments, {
    // The incident service's window counts for its dependencies too.
    fromMs: input.openedAtMs - input.cfg.incidentWindowMinutes * MINUTE_MS,
    beforeMs: input.openedAtMs,
    limit: CANDIDATES_PER_GROUP,
  });
  return { found: rows.map((row) => ({ cfg, row, siblings: rows })), total };
}

function dependenciesOf(input: CandidatesInput): {
  readonly cfgs: readonly ServiceConfig[];
  readonly gaps: readonly GapNote[];
} {
  const cfgs: ServiceConfig[] = [];
  const gaps: GapNote[] = [];
  const unread = (id: string, why: string): void => {
    const what = `The service depends on \`${id}\`, which ${why}, so its deployments are not listed.`;
    gaps.push(gap("missing_relation_emit", what));
  };
  for (const id of new Set(input.cfg.dependsOn)) {
    if (id === input.cfg.serviceId) continue;
    const cfg = input.configs.get(id);
    if (cfg === undefined) unread(id, "is not configured");
    else if (cfg.deployEnvironments.length === 0) unread(id, "has no `deploy_environments`");
    else cfgs.push(cfg);
  }
  return { cfgs, gaps };
}

const newestFirst = (a: Found, b: Found): number =>
  b.row.startedAtMs - a.row.startedAtMs || codeUnitCompare(a.row.id, b.row.id);

/** Looked up together for all services with the same forges: a pull request is found by reading them all. */
function changesOf(db: Database, listed: readonly Found[]): ReadonlyMap<string, LinkedChange> {
  const byForges = Map.groupBy(listed, (f) => distinctPrServiceColumns(f.cfg.repos).join(","));
  return new Map(
    [...byForges.values()].flatMap((group) => {
      const forges = distinctPrServiceColumns(group[0]?.cfg.repos ?? []);
      return [
        ...selectChangesForDeployments(
          db,
          group.map((f) => f.row),
          forges,
        ),
      ];
    }),
  );
}

/** What was live in its environment before it. The other parts of the same rollout are not. */
function replacedBy(db: Database, serviceId: string, row: Row): ReturnType<typeof lastSuccessful> {
  const before = lastSuccessful(db, serviceId, row, row.startedAtMs);
  const rolloutFrom = row.startedAtMs - ROLLOUT_MS;
  const samePart =
    before !== null && before.startedAtMs > rolloutFrom && sameRevision(before.sha, row.sha);
  return samePart ? lastSuccessful(db, serviceId, row, rolloutFrom) : before;
}

const lastSuccessful = (db: Database, serviceId: string, row: Row, beforeMs: number) =>
  selectLastDeploymentBefore(db, serviceId, [row.environment], beforeMs, { onlySuccessful: true });

function candidateOf(
  db: Database,
  { cfg, row, siblings }: Found,
  input: CandidatesInput,
  changes: ReadonlyMap<string, LinkedChange>,
): ChangeCandidate {
  const { openedAtMs, triggerItemId } = input;
  // Newest first, and the newest ones are all there: the last that started later is the next one.
  const later = siblings.filter((s) => s.startedAtMs > row.startedAtMs);
  // One that failed did not replace this one, so new errors may still be of either.
  const next = later.findLast((s) => s.conclusion === "success");
  const deployment = deploymentViewOf(row, openedAtMs);
  const ci = ciViewOf(selectCiRunForDeployment(db, row));
  return {
    group: cfg.serviceId === input.cfg.serviceId ? "own" : "dependency",
    service: cfg.serviceId,
    deployment,
    runIdKnown: row.externalId?.startsWith(`${row.provider}:run-`) ?? false,
    pr: prViewOf(changes.get(row.id) ?? null),
    ci,
    reasons: reasonsFor({
      openedAtMs,
      deployment,
      newest: later.length === 0,
      before: replacedBy(db, cfg.serviceId, row),
      ci,
      errors: selectNewErrors(db, {
        projects: cfg.sentryProjects,
        fromMs: row.startedAtMs,
        untilMs: openedAtMs,
        beforeMs: next?.startedAtMs ?? null,
        excludeItemId: triggerItemId,
        limit: ERRORS_PER_CANDIDATE,
      }),
    }),
  };
}

function runIdGaps(items: readonly ChangeCandidate[]): GapNote[] {
  const n = items.filter((c) => !c.runIdKnown).length;
  if (n === 0) return [];
  return [
    gap(
      "missing_relation_emit",
      `${String(n)} of these deployments ${n === 1 ? "was" : "were"} reported without a run id, so a later deployment of the same commit replaces ${n === 1 ? "it" : "them"}: Nimbus cannot see whether ${n === 1 ? "it was" : "they were"} undone.`,
      "Send the run id with the report.",
    ),
  ];
}

export function candidatesOf(
  db: Database,
  input: CandidatesInput,
): { readonly list: CandidateList; readonly gaps: readonly GapNote[] } {
  const own = deployedBy(db, input.cfg, input);
  const { cfgs, gaps } = dependenciesOf(input);
  const others = cfgs.map((cfg) => deployedBy(db, cfg, input));
  const nearest = others
    .flatMap((o) => o.found)
    .sort(newestFirst)
    .slice(0, CANDIDATES_PER_GROUP);
  const listed = [...own.found, ...nearest];
  const changes = changesOf(db, listed);
  const items = listed.map((f) => candidateOf(db, f, input, changes));
  return {
    list: {
      items,
      ownTotal: own.total,
      dependencyTotal: others.reduce((sum, o) => sum + o.total, 0),
    },
    gaps: [...gaps, ...runIdGaps(items)],
  };
}
