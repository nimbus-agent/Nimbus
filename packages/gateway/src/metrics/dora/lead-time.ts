/** Lead time for changes: from a merged pull request to the deploy that carried it. */

import type { Database } from "bun:sqlite";
import { distinctPrServiceColumns, type ServiceConfig } from "../dora-config.ts";
import { selectDeploys } from "./deploys.ts";
import type { CiRunRow, DoraGap, DoraMetricValue } from "./types.ts";
import { gapOrNull, medianOfSorted, noCiDeploysGap } from "./values.ts";

type PrRow = {
  id: string;
  modified_at: number;
  metadata: string | null;
};

type DeployIdx = {
  headSha: string | null;
  modifiedAt: number;
};

/**
 * A `ci_run` row's head commit: canonical `head_sha`, else the raw `headSha` key, but only on a
 * row written before A1 (no `meta_v`). A versioned row without `head_sha` has none.
 */
// lane-census: scope=ci_run
export function ciRunHeadSha(meta: Record<string, unknown> | null): string | null {
  if (meta === null) return null;
  const canonical = meta["head_sha"];
  if (typeof canonical === "string") return canonical;
  const raw = meta["headSha"];
  return typeof raw === "string" && meta["meta_v"] === undefined ? raw : null;
}

function buildDeployIndex(deploys: readonly CiRunRow[]): DeployIdx[] {
  return deploys.map((d) => {
    const meta = d.metadata ? (JSON.parse(d.metadata) as Record<string, unknown>) : null;
    return { headSha: ciRunHeadSha(meta), modifiedAt: d.modified_at };
  });
}

type PrLeadTime = {
  leadTime: number | null;
  approximate: boolean;
  /** Merged, but the forge recorded no merge time (Bitbucket never does): unmeasurable, not absent. */
  mergeTimeUnknown: boolean;
  /** `excludePrLabels` is set but this PR carries no labels array, so the filter could not apply. */
  labelsUnknown: boolean;
};

/** One gap slot, most consequential first: an approximation, then unmeasurable merges, then an unapplied label filter. */
function leadTimeGap(
  f: { approximate: boolean; mergeTimeUnknown: boolean; labelsUnknown: boolean },
  measured: boolean,
): DoraGap {
  if (f.approximate) return "approximate_lead_time";
  if (f.mergeTimeUnknown) return "incomplete_merge_data";
  if (!measured) return "no_deployment_data";
  return f.labelsUnknown ? "pr_labels_unavailable" : null;
}

// lane-census: scope=pr
function prLeadTime(
  pr: PrRow,
  deployIdx: readonly DeployIdx[],
  excludePrLabels: readonly string[],
): PrLeadTime {
  const meta = pr.metadata ? (JSON.parse(pr.metadata) as Record<string, unknown>) : null;
  // A merge seen only in a Search hit (no merge commit) is skipped, as when such a hit read unmerged.
  if (meta?.["merged"] !== true || meta["merged_from_search"] === true) {
    return { leadTime: null, approximate: false, mergeTimeUnknown: false, labelsUnknown: false };
  }
  const labelsUnknown = excludePrLabels.length > 0 && !Array.isArray(meta["labels"]);
  const mergedAtRaw = meta["merged_at"];
  const mergedAt = typeof mergedAtRaw === "number" ? mergedAtRaw : null;
  if (mergedAt === null) {
    return { leadTime: null, approximate: false, mergeTimeUnknown: true, labelsUnknown };
  }
  const labelsRaw = meta["labels"];
  const labels: readonly unknown[] = Array.isArray(labelsRaw) ? labelsRaw : [];
  if (labels.some((l) => typeof l === "string" && excludePrLabels.includes(l))) {
    return { leadTime: null, approximate: false, mergeTimeUnknown: false, labelsUnknown };
  }
  const mergeShaRaw = meta["merge_commit_sha"];
  const mergeSha = typeof mergeShaRaw === "string" ? mergeShaRaw : null;
  const match = deployIdx.find(
    (d) => mergeSha !== null && d.headSha === mergeSha && d.modifiedAt >= mergedAt,
  );
  if (match === undefined) {
    return { leadTime: null, approximate: true, mergeTimeUnknown: false, labelsUnknown };
  }
  return {
    leadTime: Math.floor((match.modifiedAt - mergedAt) / 1000),
    approximate: false,
    mergeTimeUnknown: false,
    labelsUnknown,
  };
}

export function leadTimeForChanges(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  if (cfg.repos.length === 0) {
    return { value: null, unit: "seconds_median", sample: 0, gap: "no_repos" };
  }
  const deploys = selectDeploys(db, cfg, nowMs, sinceMs);
  if (deploys.length === 0) {
    return { value: null, unit: "seconds_median", sample: 0, gap: noCiDeploysGap(cfg) };
  }
  const prServices = distinctPrServiceColumns(cfg.repos);
  if (prServices.length === 0) {
    return { value: null, unit: "seconds_median", sample: 0, gap: "approximate_lead_time" };
  }
  const placeholders = prServices.map(() => "?").join(",");
  const prRows = db
    .query(
      `SELECT id, modified_at, metadata FROM item
       WHERE service IN (${placeholders})
         AND type = 'pr'
         AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.bot_pr') IS NULL ELSE 1 END
         AND modified_at BETWEEN ? AND ?`,
    )
    .all(...prServices, nowMs - sinceMs, nowMs) as PrRow[];

  const deployIdx = buildDeployIndex(deploys);
  const leadTimes: number[] = [];
  let anyApproximate = false;
  let anyMergeTimeUnknown = false;
  let anyLabelsUnknown = false;
  for (const pr of prRows) {
    const r = prLeadTime(pr, deployIdx, cfg.excludePrLabels);
    if (r.approximate) anyApproximate = true;
    if (r.mergeTimeUnknown) anyMergeTimeUnknown = true;
    if (r.labelsUnknown) anyLabelsUnknown = true;
    if (r.leadTime !== null) leadTimes.push(r.leadTime);
  }
  const flags = {
    approximate: anyApproximate,
    mergeTimeUnknown: anyMergeTimeUnknown,
    labelsUnknown: anyLabelsUnknown,
  };
  if (leadTimes.length === 0) {
    return {
      value: null,
      unit: "seconds_median",
      sample: 0,
      gap: leadTimeGap(flags, false),
    };
  }
  leadTimes.sort((a, b) => a - b);
  const median = medianOfSorted(leadTimes);
  return gapOrNull({
    value: median,
    unit: "seconds_median",
    sample: leadTimes.length,
    gap: leadTimeGap(flags, true),
  });
}
