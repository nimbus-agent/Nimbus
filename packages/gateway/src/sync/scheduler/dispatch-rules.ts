/** Which services are due for a scheduled run, and whether a queued job may start now. */

import type { Database } from "bun:sqlite";
import {
  type ConnectorHealthSnapshot,
  getAllConnectorHealth,
  getConnectorHealth,
} from "../../connectors/health.ts";
import type {
  SchedulerDueRow,
  SchedulerStateRepository,
  SchedulerStateRow,
} from "../scheduler-state-repository.ts";
import type { Syncable, SyncRuntimeContext } from "../types.ts";
import { healthGatePreventsDispatch } from "./health-gate.ts";
import { type Job, settleJob } from "./job-queue.ts";

export type DispatchDeps = {
  db: Database;
  ctx: Pick<SyncRuntimeContext, "vaultLedger" | "logger">;
  sched: SchedulerStateRepository;
};

/** The services among `serviceIds` that get a scheduled job at `now`, in the given order. */
export function dueServiceIds(
  deps: DispatchDeps,
  serviceIds: Iterable<string>,
  busy: (serviceId: string) => boolean,
  now: number,
): string[] {
  const healthById = new Map(
    getAllConnectorHealth(deps.db).map((s): [string, ConnectorHealthSnapshot] => [
      s.connectorId,
      s,
    ]),
  );
  const rowMap = new Map(
    deps.sched.listDueRows().map((r): [string, SchedulerDueRow] => [r.service_id, r]),
  );
  const due: string[] = [];
  for (const id of serviceIds) {
    const row = rowMap.get(id);
    if (row === null || row === undefined || row.paused === 1 || row.status === "error") {
      continue;
    }
    const health =
      healthById.get(id) ??
      ({
        connectorId: id,
        state: "healthy",
        backoffAttempt: 0,
      } satisfies ConnectorHealthSnapshot);
    if (healthGatePreventsDispatch(deps, health, id, now, { logRateLimited: true })) {
      continue;
    }
    if (busy(id)) {
      continue;
    }
    if (row.next_sync_at != null && now >= row.next_sync_at) {
      due.push(id);
    }
  }
  return due;
}

/** A queued job, its service not in flight. A forced one starts whatever the pause or health says. */
export function canStartJob(deps: DispatchDeps, job: Job): boolean {
  const row = deps.sched.loadState(job.serviceId);
  if (row === null) {
    return false;
  }
  if (row.paused === 1 && job.reason !== "force") {
    return false;
  }
  if (row.status === "error" && job.reason !== "force") {
    return false;
  }
  if (job.reason !== "force") {
    const health = getConnectorHealth(deps.db, job.serviceId);
    const opts = { logRateLimited: false };
    if (healthGatePreventsDispatch(deps, health, job.serviceId, Date.now(), opts)) {
      return false;
    }
  }
  return true;
}

/**
 * What a job about to run needs, or `null` when it must not run; its waiters are settled here when
 * that is an error.
 */
export function resolveRunJobContext(
  sched: SchedulerStateRepository,
  connectors: ReadonlyMap<string, Syncable>,
  job: Job,
): { connector: Syncable; row: SchedulerStateRow } | null {
  const connector = connectors.get(job.serviceId);
  if (connector === undefined) {
    settleJob(job, new Error("Unknown service"));
    return null;
  }
  // Runs before `runJob`'s try: a DB error here (e.g. SQLITE_FULL) must settle the job itself.
  let row: SchedulerStateRow | null;
  try {
    if (job.clearCursor === true) {
      // `connector.sync --full`: cleared as THIS run starts — after any earlier run of the
      // service has written its cursor back — and read back by the `loadState` just below.
      sched.clearCursor(job.serviceId);
    }
    row = sched.loadState(job.serviceId);
  } catch (err) {
    settleJob(job, err);
    return null;
  }
  if (row === null) {
    settleJob(job, new Error("Missing scheduler state"));
    return null;
  }
  if (row.paused === 1 && job.reason !== "force") {
    return null;
  }
  if (row.status === "error" && job.reason !== "force") {
    return null;
  }
  return { connector, row };
}
