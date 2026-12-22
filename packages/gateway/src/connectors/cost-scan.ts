// The billed-scan bookkeeping of the usage syncs (BigQuery, Snowflake, Databricks, GCP billing): a
// statement that ran and failed cost money, so it is remembered per account and month and waits for
// its back-off day (`gcp-billing-rescan.ts`).

import { type CostMonthOutcome, own } from "./cost-month-sync.ts";
import { keepAccounts } from "./cost-sync-state.ts";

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
  const held = own(all, account) ?? {};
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
