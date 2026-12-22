import { findHoneytokensIn, honeytokensActive, redactHoneytokensIn } from "./match.ts";
import { reportHoneytokenHit } from "./report.ts";

/**
 * One argument of a log call, a planted decoy replaced and reported (I69). Logging must never throw, so an argument
 * that cannot be read is left out of the line. The reporter writes to the database, never to a logger.
 */
export function redactForLog(arg: unknown): unknown {
  if (!honeytokensActive()) return arg;
  try {
    const ids = findHoneytokensIn(arg);
    if (ids.length === 0) return arg;
    reportHoneytokenHit(ids, "log", "gateway log");
    const copy = redactHoneytokensIn(arg);
    return arg instanceof Error ? { err: copy } : copy;
  } catch {
    return "[a log value that could not be read]";
  }
}
