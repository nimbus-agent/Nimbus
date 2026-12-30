import type { Database } from "bun:sqlite";
import { azureRepoNote } from "../../agents/_lib/azure-gaps.ts";
import {
  type NoCiRunReason,
  selectChangeForDeployment,
  selectCiRunForDeployment,
  whyNoCiRun,
} from "../../agents/_lib/deployment-links.ts";
import { selectLastDeploymentBefore } from "../../agents/_lib/oncall-queries.ts";
import { distinctPrServiceColumns, type ServiceConfig } from "../../metrics/dora-config.ts";
import type { ChangeLane, DeploymentView, GapNote, PrView } from "../incident-record-types.ts";
import { type CandidatesInput, candidatesOf } from "./candidates.ts";
import { gap } from "./caps.ts";
import { ciViewOf, deploymentViewOf, MINUTE_MS, prViewOf } from "./change-views.ts";

/**
 * Lane 2, change (Phase 10 IC3, design C step 4): the last deployment before the trigger opened, inside the
 * service's `incident_window_minutes`; then the pull request and the CI run behind it, found as the on-call brief
 * finds them (`agents/_lib/deployment-links.ts`), and beside it every candidate (`candidates.ts`). TIMING ONLY: a deployment is "the last deployment before the
 * alert", never a proven cause.
 */

export type ChangeResult = { readonly lane: ChangeLane; readonly gaps: readonly GapNote[] };

function forgeGap(cfg: ServiceConfig): GapNote | null {
  const forges = new Set(cfg.repos.map((r) => r.provider));
  const nonGithub = ["gitlab", "bitbucket"].filter((p) => forges.has(p as "gitlab"));
  if (nonGithub.length === 0) return null;
  return gap(
    "missing_relation_emit",
    `The pull request behind a deployment is found only on GitHub and Azure DevOps: ${nonGithub.join(" and ")} writes no merge-commit link, so a deployment of such a repository gets no pull request here and its absence says nothing about whether a change shipped.`,
  );
}

function emptyLane(skipped: ChangeLane["skipped"]): ChangeLane {
  return { skipped, deployment: null, graphCorrelated: null, pr: null, ci: null };
}

function noCiRunGap(reason: NoCiRunReason, provider: string): GapNote {
  switch (reason) {
    case "not_reported":
      return gap(
        "missing_relation_emit",
        "This deployment carries no CI run link (it was annotated, not synced from CI), so the CI result is unknown, which does not mean no CI ran.",
      );
    case "unsupported_provider":
      return gap(
        "missing_relation_emit",
        `A run of \`${provider}\` cannot be matched to a deployment, so the CI result is unknown, which does not mean no CI ran.`,
      );
    case "not_indexed":
      return gap("missing_connector", "The CI run behind this deployment is not in the index.");
  }
}

function linkGaps(
  db: Database,
  dep: DeploymentView,
  cfg: ServiceConfig,
  pr: PrView | null,
): GapNote[] {
  const out: GapNote[] = [];
  const forge = forgeGap(cfg);
  if (dep.sha === "") {
    out.push(gap("missing_relation_emit", "No deployed commit is recorded for this deployment."));
  } else if (pr === null) {
    if (forge !== null) out.push(forge);
    // Only what lasts: a passing failure would make another version of the record.
    const parts = { pullRequests: true, builds: false, lasting: true };
    const azure = azureRepoNote(db, cfg.repos, parts);
    if (azure !== null) out.push(gap("missing_connector", azure));
  }
  return out;
}

type LastDeployment = Pick<ChangeLane, "deployment" | "pr" | "ci"> & {
  readonly gaps: readonly GapNote[];
};

const noLast = (...gaps: GapNote[]): LastDeployment => ({
  deployment: null,
  pr: null,
  ci: null,
  gaps,
});

/** The nearest earlier deployment. Outside the service's window it is not named; a gap says how far off it was. */
function lastDeployment(db: Database, { cfg, openedAtMs }: CandidatesInput): LastDeployment {
  const last = selectLastDeploymentBefore(db, cfg.serviceId, cfg.deployEnvironments, openedAtMs);
  if (last === null) {
    return noLast(
      gap(
        "missing_entity_type",
        `No deployment of \`${cfg.serviceId}\` before this item opened is in the index.`,
        "Report deployments with `POST /v1/deployments` or `nimbus deploy annotate`.",
      ),
    );
  }
  const deployment: DeploymentView = {
    ...deploymentViewOf(last, openedAtMs),
    rule: "last_deployment_before_open",
  };
  const windowMin = cfg.incidentWindowMinutes;
  // Compare in milliseconds: the minutes are floored for display, so 60 min 30 s would otherwise pass a 60 min window.
  if (openedAtMs - last.startedAtMs > windowMin * MINUTE_MS) {
    return noLast(
      gap(
        "missing_relation_emit",
        `The last deployment was ${String(deployment.minutesBeforeOpen)} minutes before, outside the configured window of ${String(windowMin)} minutes, so it is not listed as a candidate.`,
      ),
    );
  }
  const pr = prViewOf(selectChangeForDeployment(db, last, distinctPrServiceColumns(cfg.repos)));
  const ci = ciViewOf(selectCiRunForDeployment(db, last));
  return {
    deployment,
    pr,
    ci,
    gaps: [
      ...linkGaps(db, deployment, cfg, pr),
      ...(ci === null ? [noCiRunGap(whyNoCiRun(db, last), last.provider)] : []),
    ],
  };
}

/** The change lane for a bound trigger with an open time. */
export function changeLane(db: Database, input: CandidatesInput): ChangeResult {
  const { gaps, ...last } = lastDeployment(db, input);
  const candidates = candidatesOf(db, input);
  return {
    lane: { skipped: null, ...last, graphCorrelated: null, candidates: candidates.list },
    gaps: [...gaps, ...candidates.gaps],
  };
}

export function skippedChange(reason: "unbound" | "no_open_time"): ChangeResult {
  return { lane: emptyLane(reason), gaps: [] };
}
