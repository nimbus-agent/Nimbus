import type { Database } from "bun:sqlite";

import type { LocalIndex } from "../index/local-index.ts";

export type AuditExportRow = ReturnType<LocalIndex["listAuditWithChain"]>[number];

export interface AuditExportPage {
  /** Oldest first. */
  readonly rows: AuditExportRow[];
  /** Ask again with this as `afterId`; `null` when these were the last rows. */
  readonly nextAfterId: number | null;
}

/** Rows read at once. */
const PAGE_ROWS = 1_000;
/** Half of the largest reply frame (1 MiB), so a page always fits. */
const PAGE_BYTES = 512 * 1024;

type Source = Pick<LocalIndex, "listAuditWithChain">;

/** The rows after `afterId`, as many as fit one reply, and at least one when there is any. */
export function auditExportPage(index: Source, afterId: number): AuditExportPage {
  const read = index.listAuditWithChain(PAGE_ROWS, afterId);
  let bytes = 0;
  let count = 0;
  for (const row of read) {
    bytes += Buffer.byteLength(JSON.stringify(row), "utf8");
    if (count > 0 && bytes > PAGE_BYTES) break;
    count += 1;
  }
  const rows = read.slice(0, count);
  const last = rows.at(-1);
  const more = count < read.length || read.length === PAGE_ROWS;
  return { rows, nextAfterId: more && last !== undefined ? last.id : null };
}

/** The whole log, oldest first: for a file, not for a reply. */
export function wholeAuditLog(index: Source): AuditExportRow[] {
  const all: AuditExportRow[] = [];
  let after: number | null = 0;
  while (after !== null) {
    const page = auditExportPage(index, after);
    all.push(...page.rows);
    after = page.nextAfterId;
  }
  return all;
}

export function countAuditRows(db: Database): number {
  return (db.query("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
}
