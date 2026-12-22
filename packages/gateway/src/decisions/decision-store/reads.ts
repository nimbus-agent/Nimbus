/** Listing and counting decisions for a brief. */

import type { Database } from "bun:sqlite";
import { type SourceMapping, sourceFilterSql } from "../../sources/source-mapping.ts";
import type { DecisionRecord } from "../decision-types.ts";
import { type DecisionRow, hydrate } from "./rows.ts";

/**
 * The READ visibility rule for every user-facing decisions surface (`nimbus decisions`, its counts,
 * `nimbus negotiate`'s decisions lane, the `nimbus wow` selector): a row shows while its source's
 * `service:type` is in the effective decisions set. Two kinds of row show whatever the mapping
 * says — an owner-accepted `'agent'` decision (its source is a `nimbus:capture` item, which no
 * mapping can name, I28) and a row whose source item is gone (shown exactly as before mappings
 * existed). Nothing is deleted: re-including a type shows its rows again. Distinct from
 * {@link pendingWorkFilter}, which governs what the pass sends to the model and has no `'agent'`
 * arm (agent rows are never queued). Joined as `LEFT JOIN item i` on the record `d`.
 */
export function decisionVisibilityFilter(mapping: SourceMapping): {
  sql: string;
  params: string[];
} {
  const f = sourceFilterSql(mapping.typesFor("decisions"), "i");
  return {
    sql: `(d.extraction_source = 'agent' OR i.id IS NULL OR ${f.sql})`,
    params: f.params,
  };
}

/**
 * `mapping` is REQUIRED, never defaulted: a default would let a user-facing read forget it and
 * silently show an excluded type's rows. `limit` counts VISIBLE rows (the filter is in the WHERE).
 */
export function listDecisions(
  db: Database,
  opts: { sinceMs: number; minConfidence: number; limit: number; mapping: SourceMapping },
): DecisionRecord[] {
  const f = decisionVisibilityFilter(opts.mapping);
  const rows = db
    .query(
      `SELECT d.* FROM decision_record d
         LEFT JOIN item i ON i.id = d.source_item_id
        WHERE d.status = 'extracted' AND d.decided_at >= ? AND d.confidence >= ? AND ${f.sql}
        ORDER BY d.decided_at DESC, d.id ASC
        LIMIT ?`,
    )
    .all(opts.sinceMs, opts.minConfidence, ...f.params, opts.limit) as DecisionRow[];
  return hydrate(db, rows);
}

/** Counts the rows {@link decisionVisibilityFilter} shows under `mapping` (required, as above). */
export function countByStatus(
  db: Database,
  mapping: SourceMapping,
): {
  total: number;
  pending: number;
  extracted: number;
  vetoed: number;
} {
  const f = decisionVisibilityFilter(mapping);
  const rows = db
    .query(
      `SELECT d.status AS status, COUNT(*) AS n FROM decision_record d
         LEFT JOIN item i ON i.id = d.source_item_id
        WHERE ${f.sql}
        GROUP BY d.status`,
    )
    .all(...f.params) as Array<{ status: string; n: number }>;
  const get = (s: string): number => rows.find((r) => r.status === s)?.n ?? 0;
  const pending = get("pending");
  const extracted = get("extracted");
  const vetoed = get("vetoed");
  return { total: pending + extracted + vetoed, pending, extracted, vetoed };
}

/** {@link countByStatus} over rows decided at or after `sinceMs` (the brief's window). */
export function countByStatusSince(
  db: Database,
  mapping: SourceMapping,
  sinceMs: number,
): { pending: number; extracted: number; vetoed: number } {
  const f = decisionVisibilityFilter(mapping);
  const rows = db
    .query(
      `SELECT d.status AS status, COUNT(*) AS n FROM decision_record d
         LEFT JOIN item i ON i.id = d.source_item_id
        WHERE d.decided_at >= ? AND ${f.sql}
        GROUP BY d.status`,
    )
    .all(sinceMs, ...f.params) as Array<{ status: string; n: number }>;
  const get = (s: string): number => rows.find((r) => r.status === s)?.n ?? 0;
  return { pending: get("pending"), extracted: get("extracted"), vetoed: get("vetoed") };
}

/** How many rows {@link listDecisions} would show with no limit. */
export function countShown(
  db: Database,
  opts: { sinceMs: number; minConfidence: number; mapping: SourceMapping },
): number {
  const f = decisionVisibilityFilter(opts.mapping);
  const row = db
    .query(
      `SELECT COUNT(*) AS n FROM decision_record d
         LEFT JOIN item i ON i.id = d.source_item_id
        WHERE d.status = 'extracted' AND d.decided_at >= ? AND d.confidence >= ? AND ${f.sql}`,
    )
    .get(opts.sinceMs, opts.minConfidence, ...f.params) as { n: number };
  return row.n;
}
