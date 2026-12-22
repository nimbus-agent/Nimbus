import type { Database } from "bun:sqlite";
import type { Syncable, SyncResult, SyncRuntimeContext } from "../types.ts";
import { ctxFor } from "./scheduler.coverage.test-helpers.ts";

/** A trivial always-succeeding syncable used as a fixture. */
export function okSyncable(serviceId: string, intervalMs = 60_000): Syncable {
  return {
    serviceId,
    defaultIntervalMs: intervalMs,
    initialSyncDepthDays: 30,
    async sync(): Promise<SyncResult> {
      return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
    },
  };
}

/** A syncable that throws a caller-supplied value. */
export function throwingSyncable(serviceId: string, thrown: unknown): Syncable {
  return {
    serviceId,
    defaultIntervalMs: 60_000,
    initialSyncDepthDays: 30,
    async sync(): Promise<SyncResult> {
      throw thrown;
    },
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function testContext(db: Database): SyncRuntimeContext {
  return ctxFor(db);
}
