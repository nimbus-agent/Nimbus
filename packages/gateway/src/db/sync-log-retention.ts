import type { Database } from "bun:sqlite";

import { dbRun } from "./write.ts";

/**
 * The daily prune of the two logs every sync writes to: `sync_telemetry` (one row per run) and
 * `connector_health_history` (one row per recorded health transition).
 *
 * Age alone is not a safe rule. The expectation radar reads a connector's last SUCCESSFUL sync, the anomaly
 * detector seeds itself from the newest successful runs, and `nimbus connector history` shows up to 500
 * transitions. So the newest {@link SYNC_LOG_KEEP_NEWEST} rows of each group are kept at any age, where a
 * group is a connector, and for `sync_telemetry` a connector's successful and failed runs apart: a connector
 * that has failed for months keeps its last successes.
 *
 * Deletes run in small batches with a yield between them, and never inside a sync.
 */

export const SYNC_LOG_RETENTION_DAYS = 30;
export const SYNC_LOG_KEEP_NEWEST = 500;
export const SYNC_LOG_PRUNE_BATCH = 1000;
export const SYNC_LOG_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type PruneGroup = {
  readonly table: "sync_telemetry" | "connector_health_history";
  readonly timeColumn: "started_at" | "occurred_at";
  /** Fixed SQL naming one group; its only parameter is the connector. */
  readonly where: string;
  readonly connector: string;
};

function connectorsOf(db: Database, sql: string): string[] {
  return (db.query(sql).all() as { connector: string }[]).map((r) => r.connector);
}

function listGroups(db: Database): PruneGroup[] {
  const groups: PruneGroup[] = [];
  for (const connector of connectorsOf(
    db,
    "SELECT DISTINCT service AS connector FROM sync_telemetry",
  )) {
    for (const outcome of ["error_msg IS NULL", "error_msg IS NOT NULL"]) {
      groups.push({
        table: "sync_telemetry",
        timeColumn: "started_at",
        where: `service = ? AND ${outcome}`,
        connector,
      });
    }
  }
  for (const connector of connectorsOf(
    db,
    "SELECT DISTINCT connector_id AS connector FROM connector_health_history",
  )) {
    groups.push({
      table: "connector_health_history",
      timeColumn: "occurred_at",
      where: "connector_id = ?",
      connector,
    });
  }
  return groups;
}

/** Rows strictly older than this go; `null` when the group holds no more rows than are always kept. */
function groupCutoff(
  db: Database,
  g: PruneGroup,
  ageCutoffMs: number,
  keep: number,
): number | null {
  const oldestKept = db
    .query(
      `SELECT ${g.timeColumn} AS at FROM ${g.table} WHERE ${g.where} ORDER BY ${g.timeColumn} DESC LIMIT 1 OFFSET ?`,
    )
    .get(g.connector, keep - 1) as { at: number } | null;
  return oldestKept === null ? null : Math.min(ageCutoffMs, oldestKept.at);
}

export type SyncLogPruneOptions = {
  readonly nowMs: number;
  readonly yieldToEventLoop: () => Promise<void>;
  /** Checked before every group and batch, so a shutdown does not wait for a long first prune. */
  readonly stopped?: () => boolean;
  readonly batchSize?: number;
  readonly keepNewest?: number;
};

/** One full pass over both logs. Returns how many rows were deleted. */
export async function runSyncLogPrune(db: Database, opts: SyncLogPruneOptions): Promise<number> {
  const ageCutoffMs = opts.nowMs - SYNC_LOG_RETENTION_DAYS * DAY_MS;
  const batchSize = opts.batchSize ?? SYNC_LOG_PRUNE_BATCH;
  const keep = opts.keepNewest ?? SYNC_LOG_KEEP_NEWEST;
  const stopped = opts.stopped ?? (() => false);
  let deleted = 0;
  for (const g of listGroups(db)) {
    if (stopped()) break;
    const cutoff = groupCutoff(db, g, ageCutoffMs, keep);
    let more = cutoff !== null;
    while (more && !stopped()) {
      const { changes } = dbRun(
        db,
        `DELETE FROM ${g.table} WHERE id IN (
           SELECT id FROM ${g.table} WHERE ${g.where} AND ${g.timeColumn} < ? LIMIT ?)`,
        [g.connector, cutoff, batchSize],
      );
      deleted += changes;
      more = changes === batchSize;
      await opts.yieldToEventLoop();
    }
  }
  return deleted;
}

export type SyncLogRetentionTimer = { readonly clear: () => void };

export type SyncLogRetentionHandle = {
  readonly stop: () => void;
  /** Resolves when the pass in flight (if any) has finished. */
  readonly idle: () => Promise<void>;
};

function defaultYield(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function defaultSetTimer(fn: () => void, ms: number): SyncLogRetentionTimer {
  const t = setInterval(fn, ms);
  return { clear: () => clearInterval(t) };
}

/** One pass now (not awaited: boot must not block on it), then one a day; never two at once. */
export function startSyncLogRetention(
  db: Database,
  opts: {
    readonly nowMs?: () => number;
    readonly yieldToEventLoop?: () => Promise<void>;
    readonly setTimer?: (fn: () => void, ms: number) => SyncLogRetentionTimer;
  } = {},
): SyncLogRetentionHandle {
  const clock = opts.nowMs ?? Date.now;
  const yieldToEventLoop = opts.yieldToEventLoop ?? defaultYield;
  let inFlight: Promise<void> | undefined;
  let stopped = false;
  const pass = async (): Promise<void> => {
    try {
      // Yield first, so the pass's own reads do not run inside the caller's boot step.
      await yieldToEventLoop();
      await runSyncLogPrune(db, { nowMs: clock(), yieldToEventLoop, stopped: () => stopped });
    } catch {
      // Best-effort maintenance: never crash the gateway; the next day's pass tries again.
    }
  };
  const tick = (): void => {
    if (inFlight !== undefined || stopped) return;
    inFlight = pass().finally(() => {
      inFlight = undefined;
    });
  };
  tick();
  const timer = (opts.setTimer ?? defaultSetTimer)(tick, SYNC_LOG_PRUNE_INTERVAL_MS);
  return {
    stop: () => {
      stopped = true;
      timer.clear();
    },
    idle: async () => inFlight,
  };
}
