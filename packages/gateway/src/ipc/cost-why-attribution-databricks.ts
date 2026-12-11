// Phase 8 S4c: the `cost why <target>` Databricks block, after S4b's Snowflake one. The trigger is the target's
// Databricks spend in the CURRENT range: the provider family (`databricks`, a FOCUS slug `databricks-*`, Vantage), or
// any cloud's line whose service name contains "Databricks" (Azure bills Azure Databricks as an Azure service; the
// AWS and GCP marketplaces do the same). The workspace host comes from the `databricks_usage` lines and the sync's
// cursor gaps (this RPC has no Vault). Every line is text the CLI prints.
import type { Database } from "bun:sqlite";

import type { NimbusCostDatabricksConfig } from "../config/cost-databricks-toml.ts";
import type { CostLine } from "../finops/cost-line.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { allocate, type CostRule } from "../finops/cost-rules.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import type { CostWindow } from "../finops/cost-views.ts";
import { type CostTarget, matchesTarget } from "../finops/cost-why.ts";
import {
  databricksAttribution,
  databricksAttributionText,
} from "../finops/databricks-attribution.ts";
import { DATABRICKS_USAGE_SOURCE } from "../finops/databricks-usage-lines.ts";
import { loadSchedulerState } from "../sync/scheduler-store.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";

export interface CostWhyDatabricksInput {
  readonly lines: readonly CostLine[];
  readonly rules: readonly CostRule[];
  readonly target: CostTarget;
  readonly range: CostWindow;
  /** Absent: the caller has no Databricks config to offer, so no block. */
  readonly databricks?: NimbusCostDatabricksConfig;
}

const NOT_CONFIGURED =
  "Gap: this Databricks cost is not attributed; set [cost.databricks] warehouse_id to read which dbt model, Airflow task, job, notebook or user used its DBUs";

const isDatabricksSpend = (l: CostLine): boolean => {
  const p = l.provider.toLowerCase();
  return (
    p === "databricks" || p.startsWith("databricks-") || /databricks/i.test(l.serviceName ?? "")
  );
};

/** The Databricks attribution lines for the target; empty when it has no Databricks cost in the range. */
export function costWhyDatabricksAttribution(
  db: Database,
  input: CostWhyDatabricksInput,
): string[] {
  const cfg = input.databricks;
  if (cfg === undefined) return [];
  const billed = input.lines.some(
    (l) =>
      isDatabricksSpend(l) &&
      l.chargeDay >= input.range.fromDay &&
      l.chargeDay <= input.range.toDay &&
      matchesTarget(allocate(l, input.rules), input.target),
  );
  if (!billed) return [];
  if (cfg.warehouseId === null) return [NOT_CONFIGURED];
  const usage = readCostLines(db, {
    fromDay: input.range.fromDay,
    toDay: input.range.toDay,
    sources: [DATABRICKS_USAGE_SOURCE],
  });
  const cursor = decodeCostSyncCursor(
    COST_SYNC_CURSOR_PREFIXES.databricks_usage,
    loadSchedulerState(db, DATABRICKS_USAGE_SOURCE)?.cursor ?? null,
  );
  const gaps = cursor.gaps;
  // The cursor holds only the host the sync reads now (a changed host leaves its old lines behind, and the billing
  // tables are account-wide, so both would show the same usage); with no cursor yet, the stored lines decide.
  const current = new Set([
    ...Object.keys(cursor.synced),
    ...Object.keys(gaps),
    ...Object.keys(cursor.pending),
  ]);
  const hosts = (
    current.size > 0 ? [...current] : [...new Set(usage.map((l) => l.billingAccountId))]
  ).sort(codeUnitCompare);
  if (hosts.length === 0) {
    return [
      `Gap: no Databricks usage read yet for [cost.databricks] warehouse_id ${cfg.warehouseId}`,
    ];
  }
  const out: string[] = [];
  const gapLines: string[] = [];
  for (const host of hosts) {
    const reason = Object.hasOwn(gaps, host) ? gaps[host] : undefined;
    if (reason !== undefined) gapLines.push(`Gap: ${host}: ${reason}`);
    const mine = usage.filter((l) => l.billingAccountId === host);
    if (mine.length === 0) {
      // Read (or refused, named above), but with no usage in the range: say so, never "not read yet".
      if (reason === undefined) {
        gapLines.push(`Gap: ${host}: no Databricks usage recorded in ${input.range.label}`);
      }
      continue;
    }
    const workspaces = [...new Set(mine.map((l) => l.subAccountId ?? ""))].sort(codeUnitCompare);
    out.push(...databricksAttributionText(databricksAttribution(mine), host, workspaces));
  }
  return [...out, ...gapLines];
}
