/** The requests the gateway is answering now, so a restart can say what it would interrupt. */

/** A request younger than this is an ordinary read about to finish, not work to wait for. */
export const LONG_REQUEST_MS = 1_000;

const NOT_COUNTED: ReadonlySet<string> = new Set([
  // Cut off, it loses nothing: a sync goes on from its saved place at the next start.
  "connector.sync",
  // Counted where they run: by the workflow lock and the fleet scheduler.
  "workflow.resume",
  "fleet.runNow",
]);

/** Work from its first moment, unlike a read: its steps may already have changed something. */
const COUNTED_AT_ONCE: ReadonlySet<string> = new Set(["workflow.run"]);

/** A brief only reads, and can be asked for again. */
const isBrief = (method: string): boolean => method.startsWith("agents.");

export class RunningRequests {
  private readonly running = new Set<{
    readonly clientId: string;
    readonly countedAfter: number;
  }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Counts `run` as in progress until it settles, however it settles. */
  async track<T>(clientId: string, method: string, run: () => Promise<T>): Promise<T> {
    if (NOT_COUNTED.has(method) || isBrief(method)) return await run();
    const wait = COUNTED_AT_ONCE.has(method) ? Number.NEGATIVE_INFINITY : LONG_REQUEST_MS;
    const entry = { clientId, countedAfter: this.now() + wait };
    this.running.add(entry);
    try {
      return await run();
    } finally {
      this.running.delete(entry);
    }
  }

  /** How many requests of OTHER connections are work: a workflow run, or older than {@link LONG_REQUEST_MS}. */
  longRunning(exceptClientId: string): number {
    const now = this.now();
    let n = 0;
    for (const r of this.running) {
      if (r.clientId !== exceptClientId && now > r.countedAfter) n += 1;
    }
    return n;
  }
}
