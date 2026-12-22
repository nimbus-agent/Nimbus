import type { LlmPullProgressPayload } from "../ipc/types";

/** How far a model pull is, 0 to 100; 0 while the total is not known. */
export function pullPercent(row: LlmPullProgressPayload | undefined): number {
  if (row?.completedBytes === undefined || row.totalBytes === undefined || row.totalBytes <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((row.completedBytes / row.totalBytes) * 100));
}
