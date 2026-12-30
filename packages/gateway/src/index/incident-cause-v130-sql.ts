/**
 * V130 - which listed deployment the owner marked as the cause of an incident, or that none of them was.
 * Written only by `incident/cause-store.ts` (static D46(d)); no sync and no new record version touches it.
 *
 * `deployment_id` has no foreign key: a deployment that leaves the index does not take the mark with it. The
 * mark goes with its record. The store deletes it itself, because foreign keys may be off and a record made
 * again for the same alert has the same id.
 */
export const INCIDENT_CAUSE_V130_DESCRIPTION = "incident engine: the cause the owner marked";

export const INCIDENT_CAUSE_V130_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS incident_cause (
  record_id      TEXT PRIMARY KEY REFERENCES incident_record(id) ON DELETE CASCADE,
  record_version INTEGER NOT NULL,
  verdict        TEXT NOT NULL CHECK (verdict IN ('deployment', 'none')),
  deployment_id  TEXT,
  decided_at_ms  INTEGER NOT NULL,
  CHECK ((verdict = 'deployment') = (deployment_id IS NOT NULL))
)`,
];
