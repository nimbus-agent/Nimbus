/** The scheduler's pending work: which job runs next, and who is waiting on each forced one. */

import { toRejectionError } from "./failure-text.ts";

export type JobReason = "scheduled" | "continuation" | "force";

export type ForceWaiter = (err?: unknown) => void;

/**
 * One unit of scheduled work. Only FORCE jobs carry `waiters`: a `forceSync` request is owned by
 * the job queued for it, so it is settled by that job's outcome and by nothing else — a scheduled
 * or continuation run that happens to be in flight when the request arrives never settles it.
 */
export type Job = {
  serviceId: string;
  reason: JobReason;
  /** The `forceSync` callers this job answers. Present on force jobs only. */
  waiters?: ForceWaiter[];
  /** Clear the persisted cursor right before this job loads its state (`connector.sync --full`). */
  clearCursor?: boolean;
  /** Its connector was removed while it ran: its outcome is not recorded, also when the connector is back by then. */
  withdrawn?: boolean;
  /** A sign-in replaced its credential while it ran: a failure of it says nothing about the new one. */
  credentialReplaced?: boolean;
};

/** A waiter that settles the promise a `forceSync` caller holds. */
export function promiseWaiter(resolve: () => void, reject: (err: Error) => void): ForceWaiter {
  return (err?: unknown) => {
    if (err === undefined) {
      resolve();
    } else {
      reject(toRejectionError(err));
    }
  };
}

/**
 * Settle `job`'s own force waiters with its outcome (`err` undefined = success). A job without
 * waiters (scheduled, continuation) settles nothing. The waiters are taken before they are
 * called, so a job settles each caller at most once (`unregister` may already have rejected them).
 */
export function settleJob(job: Job, err?: unknown): void {
  const waiters = job.waiters;
  if (waiters === undefined || waiters.length === 0) {
    return;
  }
  job.waiters = [];
  for (const w of waiters) {
    w(err);
  }
}

/** A sign-in replaced these services' credential: mark the jobs that are running with the old one. */
export function markCredentialReplaced(
  running: ReadonlyMap<string, Job>,
  serviceIds: readonly string[],
): void {
  for (const id of serviceIds) {
    const job = running.get(id);
    if (job !== undefined) job.credentialReplaced = true;
  }
}

/** Jobs not yet started, front first. A running job is never in it. */
export class JobQueue {
  private queue: Job[] = [];
  private readonly queuedServiceIds = new Set<string>();

  jobs(): readonly Job[] {
    return this.queue;
  }

  has(serviceId: string): boolean {
    return this.queuedServiceIds.has(serviceId);
  }

  hasForce(serviceId: string): boolean {
    return this.queue.some((j) => j.serviceId === serviceId && j.reason === "force");
  }

  pushScheduled(serviceId: string): void {
    this.queue.push({ serviceId, reason: "scheduled" });
    this.queuedServiceIds.add(serviceId);
  }

  unshiftContinuation(serviceId: string): void {
    this.queue.unshift({ serviceId, reason: "continuation" });
    this.rebuildQueuedServiceIds();
  }

  /**
   * Queues `waiter` for a forced run: onto the force job already waiting, else on a new one at the
   * front, which replaces any scheduled or continuation job of the service.
   */
  requestForce(serviceId: string, waiter: ForceWaiter, full: boolean): void {
    // The queue never holds a running job (a job is taken out before it runs), so this finds a
    // force job that has not started yet, or nothing.
    const queuedForce = this.queue.find((j) => j.serviceId === serviceId && j.reason === "force");
    if (queuedForce === undefined) {
      this.queue = this.queue.filter((j) => j.serviceId !== serviceId);
      this.queue.unshift({ serviceId, reason: "force", waiters: [waiter], clearCursor: full });
      this.rebuildQueuedServiceIds();
    } else {
      queuedForce.waiters ??= [];
      queuedForce.waiters.push(waiter);
      queuedForce.clearCursor = queuedForce.clearCursor === true || full;
    }
  }

  /** Takes out every job of `serviceId` and returns them, so the caller can settle them. */
  removeService(serviceId: string): Job[] {
    const removed = this.queue.filter((j) => j.serviceId === serviceId);
    this.queue = this.queue.filter((j) => j.serviceId !== serviceId);
    this.rebuildQueuedServiceIds();
    return removed;
  }

  /** Takes out the first job `canStart` accepts, or `undefined` when none can start. */
  takeFirst(canStart: (job: Job) => boolean): Job | undefined {
    const idx = this.queue.findIndex((j) => canStart(j));
    if (idx === -1) {
      return undefined;
    }
    const [job] = this.queue.splice(idx, 1);
    this.rebuildQueuedServiceIds();
    return job;
  }

  private rebuildQueuedServiceIds(): void {
    this.queuedServiceIds.clear();
    for (const j of this.queue) {
      this.queuedServiceIds.add(j.serviceId);
    }
  }
}
