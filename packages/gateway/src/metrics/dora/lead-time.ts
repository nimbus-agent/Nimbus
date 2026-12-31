/** Lead time for changes: from a merged pull request to the deploy that carried it. */

import type { Database } from "bun:sqlite";
import { azureRepoNote } from "../../agents/_lib/azure-gaps.ts";
import { distinctPrServiceColumns, type ServiceConfig } from "../dora-config.ts";
import { selectDeployments } from "./deploys.ts";
import type { Deploy, DoraGap, DoraMetricValue } from "./types.ts";
import { gapOrNull, hasAnnotation, medianOfSorted, noCiDeploysGap, sourceGap } from "./values.ts";

type PrRow = {
  id: string;
  modified_at: number;
  metadata: string | null;
};

const SHORT_SHA = /^[0-9a-f]{7,64}$/;

/** The deployed commit is this merge commit: the same sha, or a short one that only this merge commit fits. */
function deployedCommit(sha: string, mergeSha: string, mergeShas: readonly string[]): boolean {
  if (sha === mergeSha) return true;
  if (!SHORT_SHA.test(sha) || !mergeSha.startsWith(sha)) return false;
  return mergeShas.filter((m) => m.startsWith(sha)).length === 1;
}

// lane-census: scope=pr
function mergeShaOf(meta: Record<string, unknown> | null): string | null {
  const raw = meta?.["merge_commit_sha"];
  return typeof raw === "string" ? raw.toLowerCase() : null;
}

/** Every indexed merge commit, whatever its age or author: an older one can be the one redeployed. */
// lane-census: scope=pr
function allMergeShas(db: Database, prServices: readonly string[]): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT lower(json_extract(metadata, '$.merge_commit_sha')) AS sha FROM item
       WHERE service IN (${prServices.map(() => "?").join(",")})
         AND type = 'pr'
         AND json_valid(metadata)
         AND json_type(metadata, '$.merge_commit_sha') = 'text'`,
    )
    .all(...prServices) as { sha: string }[];
  return rows.map((r) => r.sha);
}

type PrLeadTime = {
  leadTime: number | null;
  approximate: boolean;
  /** Merged, but the forge recorded no merge time (Bitbucket never does): unmeasurable, not absent. */
  mergeTimeUnknown: boolean;
  /** `excludePrLabels` is set but this PR carries no labels array, so the filter could not apply. */
  labelsUnknown: boolean;
};

/**
 * One gap slot, most consequential first: an approximation, unmeasurable merges, two sources of deploys, then an
 * unapplied label filter.
 */
function leadTimeGap(
  f: { approximate: boolean; mergeTimeUnknown: boolean; labelsUnknown: boolean },
  measured: boolean,
  source: "mixed_source" | null,
): DoraGap {
  if (f.approximate) return "approximate_lead_time";
  if (f.mergeTimeUnknown) return "incomplete_merge_data";
  if (!measured) return "no_deployment_data";
  return source ?? (f.labelsUnknown ? "pr_labels_unavailable" : null);
}

// lane-census: scope=pr
function prLeadTime(
  pr: PrRow,
  deploys: readonly Deploy[],
  mergeShas: readonly string[],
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
  const mergeSha = mergeShaOf(meta);
  const match = deploys.find(
    (d) =>
      mergeSha !== null &&
      d.sha !== null &&
      d.at >= mergedAt &&
      deployedCommit(d.sha, mergeSha, mergeShas),
  );
  if (match === undefined) {
    return { leadTime: null, approximate: true, mergeTimeUnknown: false, labelsUnknown };
  }
  return {
    leadTime: Math.floor((match.at - mergedAt) / 1000),
    approximate: false,
    mergeTimeUnknown: false,
    labelsUnknown,
  };
}

/** The lead times that could be measured, ascending, and what kept any pull request from being one. */
function measureLeadTimes(
  prRows: readonly PrRow[],
  deploys: readonly Deploy[],
  mergeShas: readonly string[],
  excludePrLabels: readonly string[],
) {
  const leadTimes: number[] = [];
  const flags = { approximate: false, mergeTimeUnknown: false, labelsUnknown: false };
  for (const pr of prRows) {
    const r = prLeadTime(pr, deploys, mergeShas, excludePrLabels);
    flags.approximate ||= r.approximate;
    flags.mergeTimeUnknown ||= r.mergeTimeUnknown;
    flags.labelsUnknown ||= r.labelsUnknown;
    if (r.leadTime !== null) leadTimes.push(r.leadTime);
  }
  leadTimes.sort((a, b) => a - b);
  return { leadTimes, flags };
}

function measuredLeadTime(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  if (cfg.repos.length === 0) {
    return { value: null, unit: "seconds_median", sample: 0, gap: "no_repos" };
  }
  const all = selectDeployments(db, cfg, nowMs, sinceMs);
  const deploys = all.filter((d) => d.outcome === "success");
  if (deploys.length === 0) {
    const gap = hasAnnotation(all) ? "no_deployment_data" : noCiDeploysGap(cfg);
    return { value: null, unit: "seconds_median", sample: 0, gap };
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

  // Only a short sha is ever compared with them.
  const anyShort = deploys.some((d) => d.sha !== null && d.sha.length < 40);
  const mergeShas = anyShort ? allMergeShas(db, prServices) : [];
  const { leadTimes, flags } = measureLeadTimes(prRows, deploys, mergeShas, cfg.excludePrLabels);
  if (leadTimes.length === 0) {
    return {
      value: null,
      unit: "seconds_median",
      sample: 0,
      gap: leadTimeGap(flags, false, sourceGap(all)),
    };
  }
  const median = medianOfSorted(leadTimes);
  return gapOrNull({
    value: median,
    unit: "seconds_median",
    sample: leadTimes.length,
    gap: leadTimeGap(flags, true, sourceGap(all)),
  });
}

export function leadTimeForChanges(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  const note = azureRepoNote(db, cfg.repos);
  const measured = measuredLeadTime(db, cfg, nowMs, sinceMs);
  return note === null ? measured : { ...measured, note };
}
