import type { Database } from "bun:sqlite";

/**
 * Which threats the step in `threat-engine.ts` looks at (Phase 12, I75). Reads only. A row whose data is damaged is
 * passed over: every look into the data stands behind `json_valid` in a CASE, because SQLite may read the two sides of
 * an AND in any order.
 */

const DAY_MS = 86_400_000;

/**
 * The records to look at again, the longest unchecked first: those whose status is not the threat's, and those whose
 * threat was written since the last look. The first half does not depend on any clock.
 */
export function selectChangedThreats(db: Database, limit: number): string[] {
  // lane-census: scope=threat service=guardduty
  const rows = db
    .query<{ id: string }, [number]>(
      `SELECT r.trigger_item_id AS id FROM incident_record r JOIN item i ON i.id = r.trigger_item_id
        WHERE r.trigger_service = 'guardduty'
          AND CASE WHEN json_valid(i.metadata)
                   THEN i.synced_at >= r.checked_at_ms
                     OR (r.status = 'open') <> (json_extract(i.metadata, '$.state') IS 'open')
                   ELSE 0 END
        ORDER BY r.checked_at_ms, r.id LIMIT ?`,
    )
    .all(limit);
  return rows.map((r) => r.id);
}

export type NewThreats = {
  readonly severities: readonly string[];
  readonly lookbackDays: number;
  readonly retentionDays: number;
  readonly nowMs: number;
  readonly limit: number;
};

/** An open threat the settings ask for that is neither old nor had a record. `$old`: before it, activity is old. */
const opensOne = (t: string): string => `
  CASE WHEN json_valid(${t}.metadata) THEN
    json_extract(${t}.metadata, '$.state') = 'open'
    AND json_extract(${t}.metadata, '$.severity') IN (SELECT value FROM json_each($severities))
    AND COALESCE(json_extract(${t}.metadata, '$.first_seen_ms') >= $began, 1)
    AND NOT COALESCE(json_extract(${t}.metadata, '$.baseline'),
                     json_extract(${t}.metadata, '$.last_seen_ms') < $old, 1)
  ELSE 0 END
  AND ${t}.modified_at >= $active
  AND NOT EXISTS (SELECT 1 FROM incident_record had WHERE had.trigger_item_id = ${t}.id)`;

/** The attack sequence the threat `i` belongs to, or NULL. */
const SEQUENCE =
  "CASE WHEN json_valid(i.metadata) THEN json_extract(i.metadata, '$.sequence_arn') END";

/**
 * The open threats that get a record now, the worst first and the newest activity first among equals. One that belongs
 * to an attack sequence is left out while that sequence has an open record or is to get one, in whichever step.
 */
export function selectNewThreats(
  db: Database,
  o: NewThreats,
): readonly { readonly id: string; readonly severity: string }[] {
  // Not beyond the retention: what it deletes would be made again at the next step, for as long as the threat goes on.
  const activeDays = Math.min(o.lookbackDays, o.retentionDays);
  return db
    .query<{ id: string; severity: string }, Record<string, string | number>>(
      `SELECT i.id, json_extract(i.metadata, '$.severity') AS severity FROM item i
        WHERE i.service = 'guardduty' AND i.type = 'threat' AND ${opensOne("i")}
          AND NOT EXISTS (
            SELECT 1 FROM item s
             WHERE s.service = 'guardduty' AND s.type = 'threat' AND s.id <> i.id
               AND s.external_id = substr(${SEQUENCE},
                                          instr(${SEQUENCE}, '/finding/') + 9)
               AND CASE WHEN json_valid(s.metadata)
                        THEN json_extract(s.metadata, '$.arn') = ${SEQUENCE}
                        ELSE 0 END
               AND (EXISTS (SELECT 1 FROM incident_record r WHERE r.trigger_item_id = s.id AND r.status = 'open')
                    OR (${opensOne("s")})))
        ORDER BY json_extract(i.metadata, '$.severity_score') DESC, i.modified_at DESC, i.id
        LIMIT $limit`,
    )
    .all({
      $severities: JSON.stringify(o.severities),
      $active: o.nowMs - activeDays * DAY_MS,
      $began: o.nowMs - o.retentionDays * DAY_MS,
      $old: o.nowMs - DAY_MS,
      $limit: o.limit,
    });
}
