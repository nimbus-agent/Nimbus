import { ErasedDuringRunError } from "../db/erasure-watch.ts";
import { type Syncable, type SyncContext, syncNoopResult } from "./types.ts";

/**
 * The run of a source that writes its own tables, and can be stopped: for good (`stop`), or because it is being
 * removed (`abortForRemoval`), after which it may be connected and run again. Both wait until the run has ended, so
 * nothing is written after them.
 */
export function stoppableRun(
  run: (ctx: SyncContext, signal: AbortSignal) => Promise<void>,
): Pick<Syncable, "sync"> & { abortForRemoval: () => Promise<void>; stop: () => Promise<void> } {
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
      if (!signal.aborted) {
        const current = run(ctx, signal);
        running = current.catch(() => {});
        await current.catch((e: unknown) => {
          if (!signal.aborted && !(e instanceof ErasedDuringRunError)) throw e;
        });
      }
      return syncNoopResult(cursor, t0);
    },
    abortForRemoval: async () => {
      await stop();
      stopping = new AbortController(); // connected again, it may run
    },
    stop,
  };
}
