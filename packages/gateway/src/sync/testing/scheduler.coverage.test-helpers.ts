import type { Database } from "bun:sqlite";
import os from "node:os";
import pino from "pino";
import { createMemoryVault } from "../../testing/bun-test-support.ts";
import { ProviderRateLimiter } from "../rate-limiter.ts";
import { unboundSyncCapabilities } from "../sync-capabilities.ts";
import type { Syncable, SyncResult, SyncRuntimeContext } from "../types.ts";

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Awaits `p`, failing fast with `label` if it has not settled within `ms`. */
export async function within<T>(p: Promise<T>, label: string, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** One macrotask turn — every microtask queued so far (a run's `.finally` → `pump`) has run. */
export function macrotask(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

export const OK: SyncResult = {
  cursor: null,
  itemsUpserted: 0,
  itemsDeleted: 0,
  hasMore: false,
  durationMs: 0,
};

export const online = async (): Promise<boolean> => true;

export function ctxFor(db: Database, extra: Partial<SyncRuntimeContext> = {}): SyncRuntimeContext {
  return {
    ...unboundSyncCapabilities(),
    db,
    vault: createMemoryVault(),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter(),
    sandboxCwd: os.tmpdir(),
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: async () => [],
    depth: "full",
    ...extra,
  };
}

export type Probe = {
  syncable: Syncable;
  calls: () => number;
  /** Resolves on the FIRST `sync()` call. */
  entered: Promise<void>;
};

/** A syncable that counts its calls; `run` decides each call's outcome (default: succeed now). */
export function probe(
  serviceId: string,
  run: (call: number) => Promise<SyncResult> = async () => OK,
  intervalMs = 60_000,
): Probe {
  let n = 0;
  const entered = deferred();
  return {
    syncable: {
      serviceId,
      defaultIntervalMs: intervalMs,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        n += 1;
        entered.resolve();
        return run(n);
      },
    },
    calls: () => n,
    entered: entered.promise,
  };
}

/** Records the call count at the moment `p` settles, and how it settled. */
export function settleSnapshot(
  p: Promise<void>,
  calls: () => number,
): Promise<{ calls: number; outcome: string }> {
  return p.then(
    () => ({ calls: calls(), outcome: "resolved" }),
    (e: unknown) => ({ calls: calls(), outcome: e instanceof Error ? e.message : String(e) }),
  );
}
