// Rows whose record could not be read, left out of the next hour's requests. In memory only: a failed
// request never changes a row, and a restart may simply ask again.

export const RECORD_RETRY_MS = 60 * 60 * 1000;

export class RecordRetryLater {
  private readonly until = new Map<string, { externalId: string; origin: string; at: number }>();

  /** `origin` is the instance's web origin: another instance's failure says nothing about this one. */
  failed(origin: string, externalId: string, nowMs: number): void {
    this.until.set(`${origin} ${externalId}`, { origin, externalId, at: nowMs + RECORD_RETRY_MS });
  }

  /** The rows of `origin` still waiting; the ones whose hour is over are forgotten. */
  waiting(origin: string, nowMs: number): string[] {
    const out: string[] = [];
    for (const [key, entry] of this.until) {
      if (entry.at <= nowMs) this.until.delete(key);
      else if (entry.origin === origin) out.push(entry.externalId);
    }
    return out;
  }
}
