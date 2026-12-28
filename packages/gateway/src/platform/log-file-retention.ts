import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** As long as the two sync logs in the database (`db/sync-log-retention.ts`). */
export const LOG_FILE_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The daily files of the gateway and the CLI. Anything else in the folder is not ours to delete. */
const DAILY_LOG = /^(?:gateway|cli)-(\d{4})-(\d{2})-(\d{2})\.log$/;

/** Deletes the daily logs of days more than 30 days ago; a file that cannot be deleted waits for the next pass. */
export function pruneLogFiles(logDir: string, now: Date): void {
  // Calendar days, so that a change to or from summer time moves nothing.
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = DAILY_LOG.exec(name);
    if (m === null) continue;
    const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (today - day <= LOG_FILE_RETENTION_DAYS * DAY_MS) continue;
    try {
      unlinkSync(join(logDir, name));
    } catch {
      // Open in another program.
    }
  }
}

/** One pass now and one each day; the returned function ends them. */
export function startLogFileRetention(logDir: string): () => void {
  pruneLogFiles(logDir, new Date());
  const timer = setInterval(() => pruneLogFiles(logDir, new Date()), DAY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
