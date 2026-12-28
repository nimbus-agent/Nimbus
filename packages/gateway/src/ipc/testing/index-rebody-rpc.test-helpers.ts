import { Database } from "bun:sqlite";
import pino from "pino";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { Syncable } from "../../sync/types.ts";
import type { IndexRebodyRpcContext } from "../index-rebody-rpc.ts";

export function freshCtx(overrides: Partial<IndexRebodyRpcContext> = {}) {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const events: Array<{ method: string; params: unknown }> = [];
  const ctx: IndexRebodyRpcContext = {
    db,
    logger: pino({ level: "silent" }),
    notify: (method: string, params: unknown) => {
      events.push({ method, params });
    },
    ...overrides,
  };
  return { db, ctx, events };
}

/**
 * A scheduler stub carrying BOTH members the rebody context picks. Written as
 * one helper rather than an inline literal per test so that widening the
 * picked surface again lands in a single place — and so no test can quietly
 * omit `setHistoryFloor` and stop covering the `--since` wiring.
 */
export function schedulerStub(
  forceSync: (serviceId: string, opts?: { full?: boolean }) => Promise<void>,
  onFloor?: (serviceId: string, floorMs: number) => void,
  registered: (serviceId: string) => boolean = () => true,
): NonNullable<IndexRebodyRpcContext["syncScheduler"]> {
  return {
    forceSync,
    setHistoryFloor: (serviceId: string, floorMs: number) => {
      onFloor?.(serviceId, floorMs);
    },
    syncableFor: (serviceId: string) =>
      registered(serviceId) ? ({ serviceId } as unknown as Syncable) : undefined,
  };
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function seedIncomplete(
  db: Database,
  service: string,
  externalId: string,
  type = "message",
) {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title: "T",
    bodyPreview: "preview only, never declared complete",
    modifiedAt: 1,
    syncedAt: 1,
  });
}

export function seedComplete(db: Database, service: string, externalId: string, type = "message") {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title: "T",
    body: "short full body",
    modifiedAt: 1,
    syncedAt: 1,
  });
}
