// Phase 8 S4b: the `cost why <target>` Snowflake block, beside S4a's BigQuery one. Nimbus has no Snowflake billing
// sync of its own, so the trigger is the target's Snowflake lines from a FOCUS import or Vantage in the CURRENT range
// (provider `snowflake`). The account is discovered without the Vault (this RPC has none): the `snowflake_usage`
// lines in the range and the account keys of that sync's cursor gaps. Billing lines are not matched by warehouse
// (FOCUS carries the account in SubAccountId, Vantage a compound value or null). Every line is text the CLI prints.
import type { Database } from "bun:sqlite";

import type { NimbusCostSnowflakeConfig } from "../config/cost-snowflake-toml.ts";
import type { CostLine } from "../finops/cost-line.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { allocate, type CostRule } from "../finops/cost-rules.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import type { CostWindow } from "../finops/cost-views.ts";
import { type CostTarget, matchesTarget } from "../finops/cost-why.ts";
import { snowflakeAttribution, snowflakeAttributionText } from "../finops/snowflake-attribution.ts";
import { SNOWFLAKE_USAGE_SOURCE } from "../finops/snowflake-usage-lines.ts";
import { loadSchedulerState } from "../sync/scheduler-store.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";

export interface CostWhySnowflakeInput {
  readonly lines: readonly CostLine[];
  readonly rules: readonly CostRule[];
  readonly target: CostTarget;
  readonly range: CostWindow;
  /** Absent: the caller has no Snowflake config to offer, so no block. */
  readonly snowflake?: NimbusCostSnowflakeConfig;
}

/**
 * A FOCUS import keeps an unknown provider name as its slug (`Snowflake Inc.` → `snowflake-inc`), and Vantage names it
 * `snowflake`; the stored ids are not rewritten, so the whole family is matched here.
 */
const isSnowflakeProvider = (provider: string): boolean => {
  const p = provider.toLowerCase();
  return p === "snowflake" || p.startsWith("snowflake-");
};

const NOT_CONFIGURED =
  "Gap: this Snowflake cost is not attributed; set [cost.snowflake] warehouse and run nimbus connector auth snowflake to read which dbt model, Airflow task, query tag or user used its credits";

/** The Snowflake attribution lines for the target; empty when it has no Snowflake cost in the range. */
export function costWhySnowflakeAttribution(db: Database, input: CostWhySnowflakeInput): string[] {
  const cfg = input.snowflake;
  if (cfg === undefined) return [];
  const inRange = (l: CostLine): boolean =>
    l.chargeDay >= input.range.fromDay && l.chargeDay <= input.range.toDay;
  const billed = input.lines.some(
    (l) =>
      isSnowflakeProvider(l.provider) &&
      inRange(l) &&
      matchesTarget(allocate(l, input.rules), input.target),
  );
  if (!billed) return [];
  if (cfg.warehouse === null) return [NOT_CONFIGURED];
  const usage = readCostLines(db, {
    fromDay: input.range.fromDay,
    toDay: input.range.toDay,
    sources: [SNOWFLAKE_USAGE_SOURCE],
  });
  const gaps = decodeCostSyncCursor(
    COST_SYNC_CURSOR_PREFIXES.snowflake_usage,
    loadSchedulerState(db, SNOWFLAKE_USAGE_SOURCE)?.cursor ?? null,
  ).gaps;
  const accounts = [
    ...new Set([...usage.map((l) => l.billingAccountId), ...Object.keys(gaps)]),
  ].sort(codeUnitCompare);
  if (accounts.length === 0) {
    return [`Gap: no Snowflake usage read yet for [cost.snowflake] warehouse ${cfg.warehouse}`];
  }
  const out: string[] = [];
  const gapLines: string[] = [];
  for (const account of accounts) {
    const reason = Object.hasOwn(gaps, account) ? gaps[account] : undefined;
    if (reason !== undefined) gapLines.push(`Gap: ${account}: ${reason}`);
    const mine = usage.filter((l) => l.billingAccountId === account);
    if (mine.length === 0) continue;
    const warehouses = [
      ...new Set(mine.flatMap((l) => (l.subAccountId === null ? [] : [l.subAccountId]))),
    ].sort(codeUnitCompare);
    out.push(
      ...snowflakeAttributionText(
        snowflakeAttribution(mine, cfg.creditPriceUsd),
        account,
        warehouses,
      ),
    );
  }
  return [...out, ...gapLines];
}
