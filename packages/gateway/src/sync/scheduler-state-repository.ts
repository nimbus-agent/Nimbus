import type { Database } from "bun:sqlite";

import {
  clearSchedulerCursor,
  countItemsForService,
  insertSyncTelemetry,
  listSchedulerDueRows,
  loadSchedulerState,
  recordSchedulerRun,
  type SchedulerDueRow,
  type SchedulerRunRecord,
  type SchedulerStateRow,
  setIntervalMs,
  setNextSyncAt,
  setPaused,
  setSchedulerCursor,
  upsertSchedulerRegistration,
} from "./scheduler-store.ts";

export type { SchedulerDueRow, SchedulerStateRow } from "./scheduler-store.ts";

export type SchedulerTelemetryInsert = Parameters<typeof insertSyncTelemetry>[1];

export interface SchedulerStateRepository {
  loadState(serviceId: string): SchedulerStateRow | null;
  /** Every service without its cursor: the dispatcher reads this on each tick. */
  listDueRows(): SchedulerDueRow[];
  upsertRegistration(
    serviceId: string,
    intervalMs: number,
    now: number,
    updateInterval: boolean,
  ): void;
  writeIntervalMs(serviceId: string, intervalMs: number): void;
  writeNextSyncAt(serviceId: string, nextSyncAt: number | null): void;
  writePaused(serviceId: string, paused: boolean): void;
  /** The cursor alone: a rate-limited / unauthenticated run's `resumeCursor`. */
  writeCursor(serviceId: string, cursor: string): void;
  /** The cursor back to NULL: a `connector.sync --full` run starts from nothing. */
  clearCursor(serviceId: string): void;
  /** A finished run's record; never the pause or the interval, which are the owner's. */
  recordRun(params: SchedulerRunRecord): void;
  insertSyncTelemetry(row: SchedulerTelemetryInsert): void;
  countItemsForService(serviceId: string): number;
}

export class SqliteSchedulerStateRepository implements SchedulerStateRepository {
  constructor(private readonly db: Database) {}

  loadState(serviceId: string): SchedulerStateRow | null {
    return loadSchedulerState(this.db, serviceId);
  }

  listDueRows(): SchedulerDueRow[] {
    return listSchedulerDueRows(this.db);
  }

  upsertRegistration(
    serviceId: string,
    intervalMs: number,
    now: number,
    updateInterval: boolean,
  ): void {
    upsertSchedulerRegistration(this.db, serviceId, intervalMs, now, updateInterval);
  }

  writeIntervalMs(serviceId: string, intervalMs: number): void {
    setIntervalMs(this.db, serviceId, intervalMs);
  }

  writeNextSyncAt(serviceId: string, nextSyncAt: number | null): void {
    setNextSyncAt(this.db, serviceId, nextSyncAt);
  }

  writePaused(serviceId: string, paused: boolean): void {
    setPaused(this.db, serviceId, paused);
  }

  writeCursor(serviceId: string, cursor: string): void {
    setSchedulerCursor(this.db, serviceId, cursor);
  }

  clearCursor(serviceId: string): void {
    clearSchedulerCursor(this.db, serviceId);
  }

  recordRun(params: SchedulerRunRecord): void {
    recordSchedulerRun(this.db, params);
  }

  insertSyncTelemetry(row: SchedulerTelemetryInsert): void {
    insertSyncTelemetry(this.db, row);
  }

  countItemsForService(serviceId: string): number {
    return countItemsForService(this.db, serviceId);
  }
}
