// Writing what a provider's FOCUS export holds for one month (`aws_billing`, `azure_billing`): per
// billing account, only the days the export covers are replaced, and the stored lines of every other
// day are supplied again unchanged.

import type { CostLine } from "../finops/cost-line.ts";
import type { SyncContext } from "../sync/types.ts";
import type { CostMonthOutcome } from "./cost-month-sync.ts";
import { linesByBillingAccount, writeCostMonthOrRetry } from "./cost-sync-state.ts";

export type CostExportSource = { readonly serviceId: string; readonly provider: string };

/**
 * One billing account's month: the given days replace those days; every other stored day is kept.
 * `days` defaults to the days of `lines`. `null` when written.
 */
export function replaceCoveredDays(
  ctx: SyncContext,
  source: CostExportSource,
  month: string,
  account: string,
  lines: readonly CostLine[],
  days: ReadonlySet<string> = new Set(lines.map((l) => l.chargeDay)),
): CostMonthOutcome | null {
  const target = { provider: source.provider, billingAccountId: account, month };
  const w = { serviceId: source.serviceId, month, logged: "message" as const };
  return writeCostMonthOrRetry(ctx, w, () => {
    const kept = ctx.readOwnCostLinesForMonth(target).filter((l) => !days.has(l.chargeDay));
    ctx.replaceCostLinesForMonth(target, [...kept, ...lines]);
  });
}

/** The export's rows of one month, written per billing account; the outcome of that month. */
export function writeExportedMonth(
  ctx: SyncContext,
  source: CostExportSource,
  month: string,
  lines: readonly CostLine[],
  nowMs: number,
): CostMonthOutcome {
  // A charge day after today cannot be written (the intake refuses it): a stated gap, not an endless retry.
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const future = lines.filter((l) => l.chargeDay > today).length;
  if (future > 0) {
    return {
      kind: "month_gap",
      reason: `${String(future)} rows of the ${month} export are dated after today; that month was not updated`,
    };
  }
  let written = 0;
  for (const [account, held] of linesByBillingAccount(lines)) {
    const refusal = replaceCoveredDays(ctx, source, month, account, held);
    if (refusal !== null) return refusal;
    written += held.length;
  }
  return { kind: "ok", lines: written, bytes: 0 };
}
