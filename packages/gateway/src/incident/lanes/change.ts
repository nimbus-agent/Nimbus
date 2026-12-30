import type { Database } from "bun:sqlite";
import {
  type LinkedChange,
  type LinkedCiRun,
  type NoCiRunReason,
  selectChangeForDeployment,
  selectCiRunForDeployment,
  whyNoCiRun,
} from "../../agents/_lib/deployment-links.ts";
import { selectLastDeploymentBefore } from "../../agents/_lib/oncall-queries.ts";
import { deterministicGraphEntityId } from "../../graph/relationship-graph.ts";
import { distinctPrServiceColumns, type ServiceConfig } from "../../metrics/dora-config.ts";
import type {
  ChangeLane,
  CiView,
  DeploymentView,
  GapNote,
  PrView,
} from "../incident-record-types.ts";
import { isTriggerService, triggerClassOf } from "../trigger-sources.ts";
import { gap, oneLine } from "./caps.ts";

/**
 * Lane 2, change (Phase 10 IC3, design C step 4): the last deployment before the trigger opened, inside the
 * service's `incident_window_minutes`; then the pull request and the CI run behind it, found as the on-call brief
 * finds them (`agents/_lib/deployment-links.ts`). TIMING ONLY: a deployment is "the last deployment before the
 * alert", never a proven cause.
 */

export type ChangeResult = { readonly lane: ChangeLane; readonly gaps: readonly GapNote[] };

const MINUTE_MS = 60_000;

/** A `correlates_with` edge from this deployment to the trigger's entity, or null when the trigger has none. */
function graphCorrelated(
  db: Database,
  deploymentId: string,
  triggerEntityType: string,
  triggerItemId: string,
): boolean | null {
  const triggerEntityId = deterministicGraphEntityId(triggerEntityType, triggerItemId);
  const exists = db.query("SELECT 1 AS n FROM graph_entity WHERE id = ?").get(triggerEntityId);
  if (exists === null) return null;
  const edge = db
    .query(
      "SELECT 1 AS n FROM graph_relation WHERE from_id = ? AND to_id = ? AND type = 'correlates_with'",
    )
    .get(deterministicGraphEntityId("deployment", deploymentId), triggerEntityId);
  return edge !== null;
}

/** The graph entity type a trigger item is written under (`graph/graph-populator.ts`). */
export function triggerEntityTypeOf(service: string): string {
  if (service === "pagerduty") return "incident";
  const monitored = isTriggerService(service) && triggerClassOf(service) === "monitoring";
  if (service === "jira" || monitored) return "alert";
  if (service === "sentry") return "error_issue";
  return "data_quality_test";
}

function deploymentView(
  d: NonNullable<ReturnType<typeof selectLastDeploymentBefore>>,
  openedAtMs: number,
): DeploymentView {
  return {
    id: d.id,
    title: oneLine(d.title),
    url: d.url,
    provider: d.provider,
    environment: d.environment,
    sha: d.sha,
    ref: d.ref,
    startedAtMs: d.startedAtMs,
    finishedAtMs: d.finishedAtMs,
    conclusion: d.conclusion,
    minutesBeforeOpen: Math.floor((openedAtMs - d.startedAtMs) / MINUTE_MS),
    rule: "last_deployment_before_open",
  };
}

function forgeGap(cfg: ServiceConfig): GapNote | null {
  const forges = new Set(cfg.repos.map((r) => r.provider));
  const nonGithub = ["gitlab", "bitbucket"].filter((p) => forges.has(p as "gitlab"));
  if (nonGithub.length === 0) return null;
  return gap(
    "missing_relation_emit",
    `The pull request behind a deployment is found only on GitHub: ${nonGithub.join(" and ")} writes no merge-commit link, so a deployment of such a repository gets no pull request here and its absence says nothing about whether a change shipped.`,
  );
}

function emptyLane(skipped: ChangeLane["skipped"]): ChangeLane {
  return { skipped, deployment: null, graphCorrelated: null, pr: null, ci: null };
}

function prViewOf(found: LinkedChange | null): PrView | null {
  if (found === null) return null;
  return { ...found.change, title: oneLine(found.change.title), rule: found.rule };
}

function ciViewOf(found: LinkedCiRun | null): CiView | null {
  if (found === null) return null;
  return { ...found.ciRun, title: oneLine(found.ciRun.title), rule: found.rule };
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

function linkGaps(dep: DeploymentView, cfg: ServiceConfig, pr: PrView | null): GapNote[] {
  const out: GapNote[] = [];
  const forge = forgeGap(cfg);
  if (dep.sha === "") {
    out.push(gap("missing_relation_emit", "No deployed commit is recorded for this deployment."));
  } else if (pr === null && forge !== null) {
    out.push(forge);
  }
  return out;
}

/**
 * The change lane for a bound trigger with an open time. The nearest earlier deployment outside the service's
 * window is NOT a candidate; a gap names its distance.
 */
export function changeLane(
  db: Database,
  input: {
    readonly cfg: ServiceConfig;
    readonly triggerItemId: string;
    readonly triggerService: string;
    readonly openedAtMs: number;
  },
): ChangeResult {
  const { cfg, openedAtMs } = input;
  const last = selectLastDeploymentBefore(db, cfg.serviceId, cfg.deployEnvironments, openedAtMs);
  if (last === null) {
    return {
      lane: emptyLane(null),
      gaps: [
        gap(
          "missing_entity_type",
          `No deployment of \`${cfg.serviceId}\` before this item opened is in the index.`,
          "Annotate deployments with `POST /v1/deployments` or sync a CI/CD connector bound to the service.",
        ),
      ],
    };
  }
  const dep = deploymentView(last, openedAtMs);
  const windowMin = cfg.incidentWindowMinutes;
  // Compare in milliseconds: the minutes are floored for display, so 60 min 30 s would otherwise pass a 60 min window.
  if (openedAtMs - last.startedAtMs > windowMin * MINUTE_MS) {
    return {
      lane: emptyLane(null),
      gaps: [
        gap(
          "missing_relation_emit",
          `The last deployment was ${String(dep.minutesBeforeOpen)} minutes before, outside the configured window of ${String(windowMin)} minutes, so it is not listed as a candidate.`,
        ),
      ],
    };
  }
  const pr = prViewOf(selectChangeForDeployment(db, last, distinctPrServiceColumns(cfg.repos)));
  const ci = ciViewOf(selectCiRunForDeployment(db, last));
  return {
    lane: {
      skipped: null,
      deployment: dep,
      graphCorrelated: graphCorrelated(
        db,
        last.id,
        triggerEntityTypeOf(input.triggerService),
        input.triggerItemId,
      ),
      pr,
      ci,
    },
    gaps: [
      ...linkGaps(dep, cfg, pr),
      ...(ci === null ? [noCiRunGap(whyNoCiRun(db, last), last.provider)] : []),
    ],
  };
}

export function skippedChange(reason: "unbound" | "no_open_time"): ChangeResult {
  return { lane: emptyLane(reason), gaps: [] };
}
