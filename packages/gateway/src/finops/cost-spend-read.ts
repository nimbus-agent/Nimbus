// Phase 8 S5a-2: one month's spend, as the cost views count it, for the Climatiq carbon estimate. It reads through
// `gatherCostViewInput` under the owner's `[cost]` config, so the same source rules apply as in `nimbus cost`
// (authoritative choices, the aggregator overlap rule, FOCUS days, the Jenkins agent split) and no bill is counted
// twice; carbon and attribution sources are already out. Only the fields Climatiq needs leave this function: the
// provider, the service name, the currency, the day and the summed money, never an account, resource, tag or name.
// A `[cost]` config error fails closed. Pure apart from its index read (static rule D48: no network).
import type { Database } from "bun:sqlite";

import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { type CostViewConfig, gatherCostViewInput } from "./cost-view-input.ts";

export interface CostSpendRow {
  readonly provider: string;
  readonly serviceName: string;
  readonly currency: string;
  readonly chargeDay: string;
  readonly amount: number;
}

export type CostSpendResult =
  | { readonly ok: true; readonly rows: readonly CostSpendRow[] }
  | { readonly ok: false; readonly error: string };

function lastDayOf(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

export function readCostViewSpendForMonth(
  db: Database,
  cfg: CostViewConfig,
  month: string,
  nowMs: number,
): CostSpendResult {
  if (cfg.error !== null) return { ok: false, error: cfg.error };
  const range = { fromDay: `${month}-01`, toDay: lastDayOf(month), label: month };
  const input = gatherCostViewInput(db, cfg, range, nowMs);
  if (input.configError !== null) return { ok: false, error: input.configError };
  const sums = new Map<string, { row: Omit<CostSpendRow, "amount">; amount: number }>();
  // Summed in one canonical order, so the same lines stored in another order give the same sums to the last bit
  // (the sums feed the month's input hash, and a changed hash would re-bill an unchanged month).
  const ordered = [...input.lines].sort(
    (a, b) =>
      codeUnitCompare(a.provider, b.provider) ||
      codeUnitCompare(a.serviceName, b.serviceName) ||
      codeUnitCompare(a.currency, b.currency) ||
      codeUnitCompare(a.chargeDay, b.chargeDay) ||
      a.billedCost - b.billedCost,
  );
  for (const l of ordered) {
    if (l.chargeDay < range.fromDay || l.chargeDay > range.toDay || l.priced === false) continue;
    const key = JSON.stringify([l.provider, l.serviceName, l.currency, l.chargeDay]);
    const s = sums.get(key);
    if (s === undefined) {
      sums.set(key, {
        row: {
          provider: l.provider,
          serviceName: l.serviceName,
          currency: l.currency,
          chargeDay: l.chargeDay,
        },
        amount: l.billedCost,
      });
    } else {
      s.amount += l.billedCost;
    }
  }
  const rows = [...sums.values()]
    .map((s) => ({ ...s.row, amount: s.amount }))
    .sort(
      (a, b) =>
        codeUnitCompare(a.provider, b.provider) ||
        codeUnitCompare(a.serviceName, b.serviceName) ||
        codeUnitCompare(a.currency, b.currency) ||
        codeUnitCompare(a.chargeDay, b.chargeDay),
    );
  return { ok: true, rows };
}
