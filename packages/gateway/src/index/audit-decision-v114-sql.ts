/**
 * V114 - the audit decision index (Phase 8.5, consent history).
 *
 * A partial index on `audit_log(id)` over the decided rows only: `approved`, `rejected` and
 * `standing_approved`. `not_required` rows, the bulk of the table, add no entry. `audit.consentHistory`
 * reads the newest decisions in `id` order, so a page is an in-order index walk that stops at its limit.
 *
 * The read's query must repeat the `IN (...)` term byte for byte, or SQLite cannot prove the partial
 * index applies and falls back to scanning the table (the V112 precedent, `resolve-ref-v112-sql.ts`).
 * Building the index reads `audit_log` once, in the migration step's transaction; there is no backfill.
 */
export const AUDIT_DECISION_V114_SQL = `CREATE INDEX IF NOT EXISTS idx_audit_log_decision ON audit_log(id)
  WHERE hitl_status IN ('approved','rejected','standing_approved')`;

export const AUDIT_DECISION_V114_DESCRIPTION =
  "audit_log decision index (Phase 8.5, consent history)";
