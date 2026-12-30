import { ErasedDuringRunError } from "../db/erasure-watch.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "./types.ts";

export type Stoppable = Pick<Syncable, "sync"> & {
  abortForRemoval: () => Promise<void>;
  stop: () => Promise<void>;
};

/**
 * A sync that can be stopped: for good (`stop`), or because it is being removed (`abortForRemoval`), after which it may
 * be connected and run again. Both wait until the run has ended, so nothing is written after them. A stopped run keeps
 * the cursor it began with.
 */
export function stoppableSync(
  run: (ctx: SyncContext, cursor: string | null, signal: AbortSignal) => Promise<SyncResult>,
): Stoppable {
  let stopping = new AbortController();
  let running: Promise<unknown> = Promise.resolve();
  const stop = async (): Promise<void> => {
    stopping.abort();
    await running;
  };
  return {
    async sync(ctx, cursor) {
      const t0 = performance.now();
      const { signal } = stopping;
      if (signal.aborted) return syncNoopResult(cursor, t0);
      const current = run(ctx, cursor, signal);
      running = current.catch(() => {});
      return current.catch((e: unknown) => {
        if (!signal.aborted && !(e instanceof ErasedDuringRunError)) throw e;
        return syncNoopResult(cursor, t0);
      });
    },
    abortForRemoval: async () => {
      await stop();
      stopping = new AbortController(); // connected again, it may run
    },
    stop,
  };
}

/** {@link stoppableSync} for a source that writes its own tables and has no cursor. */
export function stoppableRun(
  run: (ctx: SyncContext, signal: AbortSignal) => Promise<void>,
): Stoppable {
  return stoppableSync(async (ctx, cursor, signal) => {
    const t0 = performance.now();
    await run(ctx, signal);
    return syncNoopResult(cursor, t0);
  });
}
