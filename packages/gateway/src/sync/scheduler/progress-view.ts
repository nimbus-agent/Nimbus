/** What the scheduler answers about the progress of its services' syncs. */

import type { RunProgressBook, SyncProgress } from "../run-progress.ts";
import type { Job } from "./job-queue.ts";

export interface ProgressSource {
  readonly book: RunProgressBook;
  readonly inFlight: ReadonlySet<string>;
  /** The queued jobs, front first. */
  readonly queued: readonly Job[];
  readonly canStart: (job: Job) => boolean;
}

/** The progress of every service that runs or waits for its turn; a service in neither is absent. */
export function progressByService(src: ProgressSource): Map<string, SyncProgress> {
  const out = new Map<string, SyncProgress>();
  for (const id of src.inFlight) {
    const progress = src.book.read(id);
    if (progress !== undefined) out.set(id, progress);
  }
  let ahead = src.inFlight.size;
  // "Queued" is read off the queue, never stored, so a paused or removed service cannot keep it.
  for (const job of src.queued) {
    if (!src.canStart(job)) continue;
    if (!out.has(job.serviceId)) {
      const kept = job.reason === "continuation" ? src.book.read(job.serviceId) : undefined;
      out.set(job.serviceId, { ...kept, phase: "queued", queuedBehind: ahead });
    }
    ahead++;
  }
  return out;
}

/** A run ended: its numbers stay only for a continuation that is about to start. */
export function endRunProgress(src: ProgressSource, serviceId: string): void {
  const goesOn = src.queued.some(
    (j) => j.serviceId === serviceId && j.reason === "continuation" && src.canStart(j),
  );
  if (!goesOn) src.book.clear(serviceId);
}
