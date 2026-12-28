import type { Database } from "bun:sqlite";

import { compactVectorsDaily } from "./vec-compaction.ts";

/** How often the worker looks whether it has time for the daily pass. */
export const COMPACTION_CHECK_MS = 10 * 60 * 1000;

export interface CompactionScheduleDeps {
  readonly db: Database;
  readonly isIdle: () => boolean;
  readonly now?: () => number;
  readonly compact?: typeof compactVectorsDaily;
}

/**
 * One look: a pass when the worker is idle and none is running. A failure (mostly "database is locked")
 * leaves every vector where it was, and the next day's pass tries again.
 */
export function createCompactionCheck(deps: CompactionScheduleDeps): () => Promise<void> {
  const { db, isIdle, now = Date.now, compact = compactVectorsDaily } = deps;
  let running = false;
  return async () => {
    if (running || !isIdle()) return;
    running = true;
    try {
      await compact(db, now());
    } catch {
      // Best effort: housekeeping must never take the embedder down.
    } finally {
      running = false;
    }
  };
}
