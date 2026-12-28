/** Reads of the audit log, its verification mark, and the few `_meta` keys a client may set. */
import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import type { AuditEntry } from "./types.ts";

type AuditLogRow = {
  id: number;
  action_type: string;
  hitl_status: string;
  action_json: string;
  timestamp: number;
};

/**
 * One `audit_log` row as an {@link AuditEntry}, for both audit readers. `hitl_status` is read as a
 * plain string and narrowed here; a value outside the union throws rather than reaching a caller
 * typed to it.
 */
function auditEntryFromRow(r: AuditLogRow): AuditEntry {
  const status = r.hitl_status;
  if (
    status !== "approved" &&
    status !== "rejected" &&
    status !== "not_required" &&
    status !== "standing_approved"
  ) {
    throw new Error("Corrupt audit_log row: invalid hitl_status");
  }
  return {
    id: r.id,
    actionType: r.action_type,
    hitlStatus: status,
    actionJson: r.action_json,
    timestamp: r.timestamp,
  };
}

// `role_pack_card_dismissed`: the desktop's "Try a role pack" card, set once when an upgraded user
// dismisses it so it never returns (role packs P5).
const ALLOWED_META_KEYS = new Set<string>(["onboarding_completed", "role_pack_card_dismissed"]);

export function isAllowedMetaKey(key: string): boolean {
  return ALLOWED_META_KEYS.has(key);
}

export function listAuditWithChain(
  db: Database,
  limit: number,
  afterId = 0,
): Array<AuditEntry & { rowHash: string; prevHash: string }> {
  const capped = Math.min(10_000, Math.max(1, Math.floor(limit)));
  const rows = db
    .query(
      `SELECT id, action_type, hitl_status, action_json, timestamp, row_hash, prev_hash
       FROM audit_log WHERE id > ? ORDER BY id ASC LIMIT ?`,
    )
    .all(afterId, capped) as Array<AuditLogRow & { row_hash: string; prev_hash: string }>;
  return rows.map((r) => ({
    ...auditEntryFromRow(r),
    rowHash: r.row_hash,
    prevHash: r.prev_hash,
  }));
}

export function getAuditVerifiedThroughId(db: Database): number {
  const row = db.query(`SELECT value FROM _meta WHERE key = 'audit_verified_through_id'`).get() as
    | { value: string }
    | undefined;
  const n = row === undefined ? 0 : Number.parseInt(row.value, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function setAuditVerifiedThroughId(db: Database, id: number): void {
  const v = Math.max(0, Math.floor(id));
  dbRun(
    db,
    `INSERT INTO _meta (key, value) VALUES ('audit_verified_through_id', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [String(v)],
  );
}

export function getAuditSummary(db: Database): {
  byOutcome: Record<string, number>;
  byService: Record<string, number>;
  total: number;
} {
  const byOutcome: Record<string, number> = {};
  const byService: Record<string, number> = {};
  let total = 0;
  const outcomes = db
    .query("SELECT hitl_status AS outcome, COUNT(*) AS c FROM audit_log GROUP BY hitl_status")
    .all() as { outcome: string; c: number }[];
  for (const r of outcomes) {
    byOutcome[r.outcome] = r.c;
    total += r.c;
  }
  const services = db
    .query("SELECT action_type, COUNT(*) AS c FROM audit_log GROUP BY action_type")
    .all() as { action_type: string; c: number }[];
  for (const r of services) {
    const prefix = r.action_type.split(".")[0] ?? r.action_type;
    byService[prefix] = (byService[prefix] ?? 0) + r.c;
  }
  return { byOutcome, byService, total };
}

export function listAudit(db: Database, limit: number): AuditEntry[] {
  const capped = Math.min(1000, Math.max(1, Math.floor(limit)));
  const rows = db
    .query(
      `SELECT id, action_type, hitl_status, action_json, timestamp
       FROM audit_log
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(capped) as AuditLogRow[];

  return rows.map((r) => auditEntryFromRow(r));
}

export function getMeta(db: Database, key: string): string | null {
  if (!ALLOWED_META_KEYS.has(key)) {
    throw new Error(`db.getMeta: key '${key}' is not in the whitelist`);
  }
  const row = db.query("SELECT value FROM _meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Database, key: string, value: string): void {
  if (!ALLOWED_META_KEYS.has(key)) {
    throw new Error(`db.setMeta: key '${key}' is not in the whitelist`);
  }
  dbRun(
    db,
    `INSERT INTO _meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
}
