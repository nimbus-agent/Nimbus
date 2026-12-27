import type { Database } from "bun:sqlite";
import { getConnectorHealth } from "../../../connectors/health.ts";
import {
  loadSchedulerState,
  updateSchedulerState,
  upsertSchedulerRegistration,
} from "../../../sync/scheduler-store.ts";

/** A connector that stopped after repeated failures. */
export function stopped(db: Database, ...ids: string[]): void {
  for (const id of ids) {
    upsertSchedulerRegistration(db, id, 60_000, Date.now(), false);
    updateSchedulerState(db, {
      serviceId: id,
      cursor: "c1",
      intervalMs: 60_000,
      lastSyncAt: null,
      nextSyncAt: null,
      status: "error",
      errorMsg: "boom",
      consecutiveFailures: 5,
      paused: false,
    });
  }
}

export function statusOf(db: Database, id: string): string | undefined {
  return loadSchedulerState(db, id)?.status;
}

export function healthOf(db: Database, id: string): string {
  return getConnectorHealth(db, id).state;
}
