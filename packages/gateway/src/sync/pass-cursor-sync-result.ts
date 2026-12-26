import type { SyncResult } from "./types.ts";

function elapsedMs(t0: number): number {
  return Math.round(performance.now() - t0);
}

export function syncPassCursorSuccess(
  t0: number,
  bytesTransferred: number,
  defaultCursor: string,
  itemsUpserted: number,
  itemsDeleted = 0,
): SyncResult {
  return {
    cursor: defaultCursor,
    itemsUpserted,
    itemsDeleted,
    hasMore: false,
    durationMs: elapsedMs(t0),
    bytesTransferred,
  };
}

export function clampSyncTitle(title: string, maxLen = 512): string {
  return title.length > maxLen ? title.slice(0, maxLen) : title;
}
