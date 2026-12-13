/** Boot-time projection of scanner items indexed before the findings store existed (Phase 12). */

import type { Database } from "bun:sqlite";
import { syncSecurityFindingFromItem } from "./finding-store.ts";
import { PROJECTED_ITEM_TYPES } from "./projections.ts";

const DEFAULT_BATCH = 500;

interface CandidateRow {
  id: string;
  service: string;
  type: string;
  external_id: string;
  metadata: string | null;
}

function parseMetadata(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Project every projected-type item that has no finding row yet. Keyset-paginated on `item.id` so each
 * candidate is visited once even when its projection is null (SonarQube bugs and smells never get a row).
 * Idempotent; each batch is one transaction.
 */
export function backfillSecurityFindings(
  db: Database,
  opts: { batchSize?: number; nowMs?: number } = {},
): { projected: number } {
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH);
  const nowMs = opts.nowMs ?? Date.now();
  const pairs = PROJECTED_ITEM_TYPES.map(() => "(i.service = ? AND i.type = ?)").join(" OR ");
  const params = PROJECTED_ITEM_TYPES.flatMap((t) => [t.service, t.type]);
  const select = db.query<CandidateRow, (string | number)[]>(
    `SELECT i.id, i.service, i.type, i.external_id, i.metadata
       FROM item i LEFT JOIN security_finding f ON f.item_id = i.id
      WHERE f.item_id IS NULL AND (${pairs}) AND i.id > ?
      ORDER BY i.id LIMIT ?`,
  );
  let projected = 0;
  let after = "";
  try {
    for (;;) {
      const rows = select.all(...params, after, batchSize);
      if (rows.length === 0) break;
      db.transaction(() => {
        for (const r of rows) {
          const ok = syncSecurityFindingFromItem(
            db,
            {
              service: r.service,
              type: r.type,
              externalId: r.external_id,
              metadata: parseMetadata(r.metadata),
            },
            nowMs,
          );
          if (ok) projected += 1;
        }
      })();
      after = rows[rows.length - 1]?.id ?? after;
      if (rows.length < batchSize) break;
    }
  } finally {
    select.finalize();
  }
  return { projected };
}
