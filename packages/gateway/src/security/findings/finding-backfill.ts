/** Boot-time projection of scanner items indexed before the findings store existed (Phase 12). */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../../db/write.ts";
import { syncSecurityFindingFromItem } from "./finding-store.ts";
import { PROJECTED_ITEM_TYPES } from "./projections.ts";

/** `_meta` key set once the backfill has completed; a later boot skips the scan. */
export const BACKFILL_MARKER_KEY = "security_findings_backfilled";

const DEFAULT_BATCH = 500;

interface CandidateRow {
  id: string;
  service: string;
  type: string;
  external_id: string;
  metadata: string | null;
  synced_at: number;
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
 * Runs once: a `_meta` marker is written after the loop and short-circuits later boots. A row that throws is
 * logged and skipped (its next sync re-projects it through the upsert hook), so it cannot stall the boot.
 * Timestamps are the item's own `synced_at` unless `opts.nowMs` overrides it. Each batch is one transaction.
 */
export function backfillSecurityFindings(
  db: Database,
  opts: { batchSize?: number; nowMs?: number } = {},
): { projected: number } {
  if (db.query("SELECT 1 AS one FROM _meta WHERE key = ?").get(BACKFILL_MARKER_KEY) !== null) {
    return { projected: 0 };
  }
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH);
  const pairs = PROJECTED_ITEM_TYPES.map(() => "(i.service = ? AND i.type = ?)").join(" OR ");
  const params = PROJECTED_ITEM_TYPES.flatMap((t) => [t.service, t.type]);
  const select = db.query<CandidateRow, (string | number)[]>(
    `SELECT i.id, i.service, i.type, i.external_id, i.metadata, i.synced_at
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
      dbTransaction(db, () => {
        for (const r of rows) {
          try {
            const ok = syncSecurityFindingFromItem(
              db,
              {
                service: r.service,
                type: r.type,
                externalId: r.external_id,
                metadata: parseMetadata(r.metadata),
              },
              opts.nowMs ?? r.synced_at,
            );
            if (ok) projected += 1;
          } catch (err) {
            process.stderr.write(
              `nimbus: [security-findings] backfill failed for ${r.id}: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
      });
      after = rows.at(-1)?.id ?? after;
      if (rows.length < batchSize) break;
    }
  } finally {
    select.finalize();
  }
  dbRun(db, "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)", [BACKFILL_MARKER_KEY, "1"]);
  return { projected };
}
