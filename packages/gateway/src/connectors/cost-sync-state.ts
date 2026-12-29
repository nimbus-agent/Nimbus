// What the cost syncs do around the month loop (`cost-month-sync.ts`): narrowing the cursor's maps to
// the accounts still configured, ending a run that reads nothing, and writing a month's lines with a
// refusal turned into a retry.

import type { CostLine } from "../finops/cost-line.ts";
import { type CostSyncCursor, encodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { SyncContext, SyncResult } from "../sync/types.ts";
import { ownValue } from "../util/json-object.ts";
import type { CostMonthOutcome } from "./cost-month-sync.ts";

/** A cursor map kept only for `accounts`: an account no longer listed leaves nothing behind. */
export function keepAccounts<T>(
  map: Readonly<Record<string, T>>,
  accounts: readonly string[],
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const account of accounts) {
    const v = ownValue(map, account);
    if (v !== undefined) out[account] = v;
  }
  return out;
}

/** A run that read nothing and writes `next` as the cursor. */
export function idleCostSync(t0: number, prefix: string, next: CostSyncCursor): SyncResult {
  return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(prefix, next), 0);
}

/** The cursor of a source that has read nothing yet. Only ever written out, never changed. */
const NOTHING_SYNCED: CostSyncCursor = { gaps: {}, synced: {}, pending: {} };

/** A run that read nothing and keeps the stored cursor whole (an empty one on the first run). */
export function unreadCostSync(
  t0: number,
  prefix: string,
  cursor: string | null,
  empty: CostSyncCursor = NOTHING_SYNCED,
): SyncResult {
  return syncPassCursorSuccess(t0, 0, cursor ?? encodeCostSyncCursor(prefix, empty), 0);
}

export type CostMonthWrite = {
  readonly serviceId: string;
  readonly month: string;
  /**
   * What the warning records of a refusal: the error's message, or only its name where a message
   * could repeat a warehouse's own text.
   */
  readonly logged: "message" | "name";
};

export type CostMonthTarget = {
  readonly provider: string;
  readonly billingAccountId: string;
  readonly month: string;
};

function errorDetail(e: unknown, logged: CostMonthWrite["logged"]): string {
  if (logged === "name") return e instanceof Error ? e.name : "error";
  return e instanceof Error ? e.message : String(e);
}

/**
 * Runs a write of a month's lines: `null` when it went through, else the outcome that stops the
 * month. A refusal is warned about and leaves the month pending.
 */
export function writeCostMonthOrRetry(
  ctx: SyncContext,
  w: CostMonthWrite,
  write: () => void,
  what = "the lines were refused",
): CostMonthOutcome | null {
  try {
    write();
  } catch (e) {
    ctx.logger.warn(
      { serviceId: w.serviceId, month: w.month, err: errorDetail(e, w.logged) },
      `${w.serviceId} sync: ${what}; retrying next run`,
    );
    return { kind: "retry" };
  }
  return null;
}

/** Replaces a month's stored lines whole. */
export function replaceCostMonth(
  ctx: SyncContext,
  source: Pick<CostMonthWrite, "serviceId" | "logged">,
  target: CostMonthTarget,
  lines: readonly CostLine[],
): CostMonthOutcome | null {
  return writeCostMonthOrRetry(ctx, { ...source, month: target.month }, () =>
    ctx.replaceCostLinesForMonth(target, lines),
  );
}

export function linesByBillingAccount(lines: readonly CostLine[]): Map<string, CostLine[]> {
  const m = new Map<string, CostLine[]>();
  for (const l of lines) {
    const held = m.get(l.billingAccountId);
    if (held === undefined) m.set(l.billingAccountId, [l]);
    else held.push(l);
  }
  return m;
}
