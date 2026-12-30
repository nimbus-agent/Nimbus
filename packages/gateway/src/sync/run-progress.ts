/**
 * What a running sync has done so far, so its owner can tell slow from stuck. In memory only: a
 * restart begins at zero. It holds numbers, never an item's title, an address or an error text.
 */

import type { JobReason } from "./scheduler/job-queue.ts";
import type { SyncContext } from "./types.ts";

export interface SyncProgress {
  readonly phase: "queued" | "working" | "waiting";
  /** Epoch ms. Absent while the first run is still queued. */
  readonly startedAt?: number;
  /** Items saved since `startedAt`, changed ones included. */
  readonly itemsSaved?: number;
  /** Epoch ms of the last sign of life. */
  readonly lastActivityAt?: number;
  /** Epoch ms at which a request goes on that waits for the service's request limit. */
  readonly waitingUntil?: number;
  /** How many syncs run or start before this one. */
  readonly queuedBehind?: number;
}

/** What one run reports. After its record is cleared, or another run began, every call does nothing. */
export interface ProgressHooks {
  active(): void;
  saved(items: number): void;
  /** One request that may wait for its turn; `done` ends its wait. */
  request(): { waits: (untilMs: number) => void; done: () => void };
}

interface RunRecord {
  startedAt: number;
  itemsSaved: number;
  lastActivityAt: number;
  readonly waits: Map<object, number>;
}

export class RunProgressBook {
  private readonly records = new Map<string, RunRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A continuation goes on with the time and the count of the run before it; any other run starts at zero. */
  begin(serviceId: string, reason: JobReason): ProgressHooks {
    const at = this.now();
    const before = reason === "continuation" ? this.records.get(serviceId) : undefined;
    const record: RunRecord = {
      startedAt: before?.startedAt ?? at,
      itemsSaved: before?.itemsSaved ?? 0,
      lastActivityAt: at,
      waits: new Map(),
    };
    this.records.set(serviceId, record);
    const live = (write: () => void): void => {
      if (this.records.get(serviceId) !== record) return;
      record.lastActivityAt = this.now();
      write();
    };
    return {
      active: () => live(() => undefined),
      saved: (items) =>
        live(() => {
          record.itemsSaved += items;
        }),
      request: () => {
        const key = {};
        return {
          waits: (untilMs) => live(() => record.waits.set(key, untilMs)),
          done: () => live(() => record.waits.delete(key)),
        };
      },
    };
  }

  clear(serviceId: string): void {
    this.records.delete(serviceId);
  }

  clearAll(): void {
    this.records.clear();
  }

  /** The numbers of the service's active or continuing run. */
  read(serviceId: string): SyncProgress | undefined {
    const r = this.records.get(serviceId);
    if (r === undefined) return undefined;
    const until = Math.max(0, ...r.waits.values());
    const { startedAt, itemsSaved, lastActivityAt } = r;
    const base = { startedAt, itemsSaved, lastActivityAt };
    return until > this.now()
      ? { phase: "waiting", ...base, waitingUntil: until }
      : { phase: "working", ...base };
  }
}

/**
 * The context of a run that reports to `hooks`. EVERY function of the context counts as a sign of
 * life, so a new one needs no entry here; an item counts as saved once its batch is committed.
 */
export function observedContext(ctx: SyncContext, hooks: ProgressHooks): SyncContext {
  const observed: Record<string, unknown> = { ...ctx };
  for (const [name, value] of Object.entries(ctx)) {
    if (typeof value !== "function") continue;
    observed[name] = (...args: unknown[]): unknown => {
      hooks.active();
      return Reflect.apply(value, ctx, args);
    };
  }
  // Items saved in an open batch; `null` outside one.
  let held: number | null = null;
  const upsertItem: SyncContext["upsertItem"] = (row) => {
    ctx.upsertItem(row);
    if (held === null) hooks.saved(1);
    else held++;
  };
  const writeBatch: SyncContext["writeBatch"] = (fn) => {
    if (held !== null) return ctx.writeBatch(fn);
    held = 0;
    try {
      const result = ctx.writeBatch(fn);
      hooks.saved(held);
      return result;
    } finally {
      held = null;
    }
  };
  return {
    ...(observed as unknown as SyncContext),
    upsertItem,
    writeBatch,
    rateLimiter: ctx.rateLimiter.observedBy(hooks),
  };
}
