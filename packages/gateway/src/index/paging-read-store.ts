import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";

/**
 * When the incidents of each paging tool were last read up to the newest one: the start of that run, by this
 * computer's clock. An alert waits for a page only until one was read this way after it began. A run that lost
 * a page counts as successful for the connector, so its own times cannot answer this.
 */

export type PagingService = "pagerduty" | "jira";

const PAGING_SERVICES: ReadonlySet<string> = new Set<PagingService>(["pagerduty", "jira"]);

export function isPagingService(serviceId: string): serviceId is PagingService {
  return PAGING_SERVICES.has(serviceId);
}

const keyOf = (service: PagingService): string => `paging_read_ms:${service}`;

/** The newest run wins: runs of one tool never overlap, and a clock that was set back must count. */
export function notePagesRead(db: Database, service: PagingService, startedAtMs: number): void {
  dbRun(db, "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)", [
    keyOf(service),
    String(startedAtMs),
  ]);
}

/** The tool was removed: what a new connection still has to read is not known. */
export function forgetPagesRead(db: Database, serviceId: string): void {
  if (isPagingService(serviceId)) dbRun(db, "DELETE FROM _meta WHERE key = ?", [keyOf(serviceId)]);
}

export function pagesReadMs(db: Database, service: PagingService): number | null {
  const row = db.query("SELECT value FROM _meta WHERE key = ?").get(keyOf(service)) as {
    value: string;
  } | null;
  return row === null ? null : Number(row.value);
}
