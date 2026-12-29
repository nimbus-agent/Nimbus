// Phase 7 (the Cost Pack, slice 11a; owner rulings 2026-11-28): AWS cost lines from a FOCUS 1.0 CSV Data Export
// the owner created in S3 (`[cost.aws] export = "s3://bucket/prefix"`; nothing is read until that is set).
//
// A companion of `aws` (`aws_billing`): it reads the Vault's shared `aws.*` credentials through its grant and
// runs the AWS CLI (`connectors/_lib/aws-cli.ts`, the I1 scoped env). `aws-billing-export.ts` lists the export
// and reads one billing period; this file writes it. The "account" of the month loop is the export location; the
// cost lines' billing account is the FOCUS `BillingAccountId` (the payer account).
//
// Per period and billing account the lines are written ONCE through `replaceCostLinesForMonth` (D24), and only
// the days the export covers are replaced: the stored lines of every other day are supplied again unchanged
// (`readOwnCostLinesForMonth`), as a FOCUS file import replaces only the days its file covers. A billing account
// the export no longer lists keeps its lines.
//
// Slice 11b: with `cost_explorer = true` and NO export, the days come from AWS Cost Explorer instead
// (`aws-cost-explorer.ts`; USD 0.01 per request, bounded, opt-in). Cost Explorer is never queried otherwise.
import type { NimbusCostAwsConfig } from "../config/cost-aws-toml.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { ownValue } from "../util/json-object.ts";
import { awsCredentialsExtra } from "./_lib/aws-cli.ts";
import {
  AWS_BILLING_SOURCE,
  AWS_COST_GAPS,
  AWS_COST_PROVIDER,
  type AwsBillingCli,
  awsBillingCli,
  type ExportListing,
  listExport,
  readExportMonth,
} from "./aws-billing-export.ts";
import {
  AWS_CE_ACCOUNT_KEY,
  AWS_CE_RETRY_CURRENT_DAYS,
  AWS_CE_RETRY_PAST_DAYS,
  AWS_CE_RUN_BUDGET_MS,
  type AwsCeCli,
  awsCeCli,
  type CeRequestCounter,
  readCeMonth,
  resolvePayerAccount,
} from "./aws-cost-explorer.ts";
import { replaceCoveredDays, writeExportedMonth } from "./cost-export-month.ts";
import { type CostMonthOutcome, runCostAccounts } from "./cost-month-sync.ts";
import { idleCostSync, keepAccounts, unreadCostSync } from "./cost-sync-state.ts";

export const AWS_BILLING_SERVICE_ID = AWS_BILLING_SOURCE;
const DAY_MS = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.aws_billing;
/** The cursor key of a gap that belongs to the configuration, not to an export location. */
const CONFIG_KEY = "aws";
const AWS_LINES = { serviceId: AWS_BILLING_SERVICE_ID, provider: AWS_COST_PROVIDER };

export type AwsBillingCostSyncableOptions = {
  /**
   * `[cost.aws]`, read at every run so a config edit takes effect on the next one; null when the cost config
   * could not be read (the run then keeps its cursor whole).
   */
  readonly aws: () => NimbusCostAwsConfig | null;
  /** Test seams. */
  readonly now?: () => number;
  readonly cli?: AwsBillingCli;
  /** Test seam for the Cost Explorer calls (`ce`, `organizations`, `sts`). */
  readonly ce?: AwsCeCli;
  /** Test seam: the wall-clock budget of the Cost Explorer part of a run. */
  readonly ceBudgetMs?: number;
};

type FetchMonth = (account: string, month: string) => Promise<CostMonthOutcome>;

/** The export path: one listing per run, then one billing period per month. */
function exportMonthFetcher(
  ctx: SyncContext,
  cli: AwsBillingCli,
  exportAt: { readonly bucket: string; readonly prefix: string },
  nowMs: number,
): FetchMonth {
  let listing: Promise<ExportListing> | null = null;
  const listOnce = (): Promise<ExportListing> =>
    (listing ??= listExport(ctx, cli, exportAt.bucket, exportAt.prefix));
  return async (_account, month) => {
    const l = await listOnce();
    if (l.kind === "gap") return { kind: "gap", reason: l.reason };
    const ref = l.periods.get(month);
    // A month the export has no folder for (it started later, or its first delivery is pending) is not a gap.
    if (ref === undefined) return { kind: "ok", lines: 0, bytes: 0 };
    const read = await readExportMonth(cli, exportAt.bucket, exportAt.prefix, ref, month);
    if (!Array.isArray(read)) return read as CostMonthOutcome;
    return writeExportedMonth(ctx, AWS_LINES, month, read, nowMs);
  };
}

/** What the Cost Explorer path remembers between runs (the cursor's `payer` and `ceFailed`). */
type CeState = { payer: string | undefined; readonly ceFailed: Record<string, string> };

const DAY_MS_ = 86_400_000;

/** A month whose read failed for good is not billed again before its back-off ends: weekly past, daily current. */
function inBackoff(failedDay: string, month: string, today: string): boolean {
  const waitDays = month === today.slice(0, 7) ? AWS_CE_RETRY_CURRENT_DAYS : AWS_CE_RETRY_PAST_DAYS;
  return (Date.parse(today) - Date.parse(failedDay)) / DAY_MS_ < waitDays;
}

/**
 * The Cost Explorer path (opt-in, no export): the payer account is resolved once (then kept in the cursor), each
 * month is read whole or not at all. A reply that covers days is authoritative for those days (an empty one
 * clears them); a reply that covers no day never clears a month that holds lines. An `Estimated` month is written
 * and stays pending. A month whose read failed for good is not billed again until its back-off ends.
 */
function ceMonthFetcher(
  ctx: SyncContext,
  ce: AwsCeCli,
  nowMs: number,
  counter: CeRequestCounter,
  state: CeState,
  deadlineMs: number,
): FetchMonth {
  let payer: Promise<{ id: string } | { gap: string }> | null = null;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const failed = (month: string, outcome: CostMonthOutcome): CostMonthOutcome => {
    state.ceFailed[month] = today;
    return outcome;
  };
  return async (_account, month) => {
    const failedDay = ownValue(state.ceFailed, month);
    if (failedDay !== undefined && inBackoff(failedDay, month, today)) {
      return {
        kind: "month_gap",
        reason: `Cost Explorer for ${month} failed on ${failedDay} and is retried at most weekly (the running month daily); that month was not updated`,
      };
    }
    if (state.payer === undefined) {
      payer ??= resolvePayerAccount(ctx, ce);
      const resolved = await payer;
      if ("gap" in resolved) return { kind: "gap", reason: resolved.gap };
      state.payer = resolved.id;
    }
    const id = state.payer;
    const read = await readCeMonth(ctx, ce, id, month, nowMs, counter, deadlineMs);
    if (read.kind === "month_gap") return failed(month, read);
    if (read.kind !== "lines") return read;
    if (read.days.size === 0) {
      const held = ctx.readOwnCostLinesForMonth({
        provider: AWS_COST_PROVIDER,
        billingAccountId: id,
        month,
      });
      if (held.length > 0) {
        return failed(month, {
          kind: "month_gap",
          reason: `Cost Explorer covered no day of ${month}, which holds stored lines; that month was not updated`,
        });
      }
      delete state.ceFailed[month];
      return { kind: "ok", lines: 0, bytes: 0, pending: read.estimated };
    }
    const refused = replaceCoveredDays(ctx, AWS_LINES, month, id, read.lines, read.days);
    if (refused !== null) return refused;
    delete state.ceFailed[month];
    return { kind: "ok", lines: read.lines.length, bytes: 0, pending: read.estimated };
  };
}

export function createAwsBillingCostSyncable(options: AwsBillingCostSyncableOptions): Syncable {
  return {
    serviceId: AWS_BILLING_SERVICE_ID,
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const cfg = options.aws();
      if (cfg === null) return unreadCostSync(t0, PREFIX, cursor);
      const exportAt = cfg.export;
      const ceRequests: CeRequestCounter = { requests: 0 };
      const viaCostExplorer = exportAt === null && cfg.costExplorer;
      const accounts = ((): string[] => {
        if (exportAt !== null) return [`s3://${exportAt.bucket}/${exportAt.prefix}`];
        return viaCostExplorer ? [AWS_CE_ACCOUNT_KEY] : [];
      })();
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const idle = (gaps: Record<string, string>): SyncResult =>
        idleCostSync(t0, PREFIX, {
          gaps,
          synced: keepAccounts(prev.synced, accounts),
          pending: keepAccounts(prev.pending, accounts),
        });
      if (exportAt === null && !cfg.costExplorer) {
        return idle({ [CONFIG_KEY]: AWS_COST_GAPS.notConfigured });
      }
      const extra = await awsCredentialsExtra(ctx);
      // No usable credentials: nothing is read, and the gaps recorded earlier are kept, not cleared.
      if (extra === null) return idle(keepAccounts(prev.gaps, accounts));
      const nowMs = (options.now ?? Date.now)();
      const ceState: CeState = { payer: prev.payer, ceFailed: { ...prev.ceFailed } };
      const fetchMonth =
        exportAt === null
          ? ceMonthFetcher(
              ctx,
              options.ce ?? awsCeCli(ctx),
              nowMs,
              ceRequests,
              ceState,
              Date.now() + (options.ceBudgetMs ?? AWS_CE_RUN_BUDGET_MS),
            )
          : exportMonthFetcher(ctx, options.cli ?? awsBillingCli(ctx, extra), exportAt, nowMs);
      const run = await runCostAccounts(prev, accounts, nowMs, fetchMonth);
      const stillPending = new Set(ownValue(run.cursor.pending, AWS_CE_ACCOUNT_KEY) ?? []);
      const ceFailed = Object.fromEntries(
        Object.entries(ceState.ceFailed).filter(([m]) => stillPending.has(m)),
      );
      const nextCursor = viaCostExplorer
        ? {
            ...run.cursor,
            ...(ceState.payer === undefined ? {} : { payer: ceState.payer }),
            ...(Object.keys(ceFailed).length > 0 ? { ceFailed } : {}),
          }
        : run.cursor;
      if (viaCostExplorer) {
        ctx.logger.info(
          { serviceId: AWS_BILLING_SERVICE_ID, ceRequests: ceRequests.requests },
          "aws_billing sync: Cost Explorer requests this run (each is billed USD 0.01)",
        );
      }
      return syncPassCursorSuccess(
        t0,
        run.bytes,
        encodeCostSyncCursor(PREFIX, nextCursor),
        run.lines,
      );
    },
  };
}
