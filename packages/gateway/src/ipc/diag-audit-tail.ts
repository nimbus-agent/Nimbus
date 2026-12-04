import type { AuditEntry } from "../index/local-index.ts";

/** One row of `diag.snapshot`'s `auditLogTail`: metadata only, never the action payload (I63). */
export type DiagAuditTailRow = Pick<AuditEntry, "id" | "actionType" | "hitlStatus" | "timestamp">;

/**
 * Projects an audit row onto an ALLOWLIST of metadata fields. Built field by field rather than by
 * deleting `actionJson`, so a column added to the row later never reaches this tail. `diag.snapshot`
 * is served to every kind, over LAN and to the renderer, so its tail must carry no payload.
 */
export function diagAuditTailRow(entry: AuditEntry): DiagAuditTailRow {
  return {
    id: entry.id,
    actionType: entry.actionType,
    hitlStatus: entry.hitlStatus,
    timestamp: entry.timestamp,
  };
}
