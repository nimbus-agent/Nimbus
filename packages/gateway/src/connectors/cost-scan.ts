// The billed-scan bookkeeping of the usage syncs (BigQuery, Snowflake, Databricks, GCP billing): a
// statement that ran and failed cost money, so it is remembered per account and month and waits for
// its back-off day (`gcp-billing-rescan.ts`).

import type { CostLine } from "../finops/cost-line.ts";
import type { SyncContext } from "../sync/types.ts";
import { ownValue } from "../util/json-object.ts";
import type { CostMonthOutcome } from "./cost-month-sync.ts";
import { type CostMonthTarget, keepAccounts, replaceCostMonth } from "./cost-sync-state.ts";
import { nextScanDay, scanDue } from "./gcp-billing-rescan.ts";

/** account → month → the UTC day a billed scan of it last failed. */
export type FailedScans = Record<string, Record<string, string>>;

/** A run's working copy of the stored failures of `accounts`. */
export function failedScansOf(
  stored: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  accounts: readonly string[],
): FailedScans {
  const out: FailedScans = {};
  for (const [account, months] of Object.entries(keepAccounts(stored ?? {}, accounts))) {
    out[account] = { ...months };
  }
  return out;
}

/** The working record of one account, created on first use. */
export function scansOfAccount(all: FailedScans, account: string): Record<string, string> {
  const held = ownValue(all, account) ?? {};
  all[account] = held;
  return held;
}

/** The cursor's `failedScan` member: absent when nothing is waiting. */
export function failedScanMember(all: FailedScans): { failedScan?: FailedScans } {
  const waiting = Object.fromEntries(
    Object.entries(all).filter(([, months]) => Object.keys(months).length > 0),
  );
  return Object.keys(waiting).length > 0 ? { failedScan: waiting } : {};
}

/** A result with rows that could not be read leaves its month as stored, and says so. */
export function unreadableRowsGap(
  skipped: number,
  month: string,
  what: string,
): Extract<CostMonthOutcome, { kind: "month_gap" }> {
  return {
    kind: "month_gap",
    reason: `${String(skipped)} ${skipped === 1 ? "row" : "rows"} of the ${month} ${what} could not be read; that month was not updated`,
  };
}

/** The gap of a usage statement that ran and failed: what broke, and when warehouse time is next spent. */
export function failedStatementGap(
  words: { readonly vendor: string; readonly spends: string },
  r: Exclude<CostMonthOutcome, { kind: "ok" }>,
  month: string,
  today: string,
): CostMonthOutcome {
  const next = nextScanDay(today, month, today);
  const why =
    r.kind === "retry"
      ? `a ${words.vendor} request failed after the ${month} statement started`
      : r.reason;
  return {
    kind: "month_gap",
    reason: `${why}; the next statement (which uses ${words.spends}) runs on ${next}`,
  };
}

/** The gap of a usage statement still waiting for its back-off day; null when it may run today. */
export function backedOffStatement(
  failedDay: string | undefined,
  month: string,
  today: string,
): CostMonthOutcome | null {
  if (scanDue(failedDay, month, today)) return null;
  const day = failedDay as string;
  return {
    kind: "month_gap",
    reason: `the ${month} usage statement failed on ${day}; the next one runs on ${nextScanDay(day, month, today)}`,
  };
}

/**
 * What a billed scan's result does to its month. Rows that could not be read leave the month as
 * stored and count as a failed scan (`scanned`); otherwise the month is replaced whole and no
 * longer waits for a back-off day.
 */
export function storeScannedMonth(
  ctx: SyncContext,
  source: { readonly serviceId: string; readonly logged: "message" | "name" },
  target: CostMonthTarget,
  mapped: { readonly lines: readonly CostLine[]; readonly skipped: number },
  what: string,
  failed: Record<string, string>,
  scanned: (gap: { kind: "month_gap"; reason: string }) => CostMonthOutcome,
): CostMonthOutcome {
  if (mapped.skipped > 0) {
    return scanned(unreadableRowsGap(mapped.skipped, target.month, what));
  }
  const refused = replaceCostMonth(ctx, source, target, mapped.lines);
  if (refused !== null) return refused;
  delete failed[target.month];
  return { kind: "ok", lines: mapped.lines.length, bytes: 0 };
}
