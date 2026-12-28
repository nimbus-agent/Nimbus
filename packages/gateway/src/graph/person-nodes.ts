import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";
import { upsertGraphEntityNamespaced } from "./relationship-graph.ts";

/**
 * Two people turned out to be one: what the graph tells of `goneId` it tells of `kept` from now on, and `goneId`
 * leaves it. A person is always at the `from` end of a relation. What both did is told once, with the later date.
 */
export function mergePersonNodes(
  db: Database,
  kept: { id: string; label: string },
  goneId: string,
): void {
  const gone = db
    .query("SELECT id, service FROM graph_entity WHERE type = 'person' AND external_id = ?")
    .get(goneId) as { id: string; service: string | null } | null;
  if (gone === null) return;
  const node = upsertGraphEntityNamespaced(db, {
    type: "person",
    externalId: kept.id,
    label: kept.label,
    service: gone.service,
    writer: "symbols",
    metadata: {},
  });
  dbRun(
    db,
    `INSERT INTO graph_relation (from_id, to_id, type, weight, metadata, created_at)
     SELECT ?, to_id, type, weight, metadata, created_at FROM graph_relation WHERE from_id = ?
     ON CONFLICT (from_id, to_id, type) DO UPDATE SET created_at = max(created_at, excluded.created_at)`,
    [node, gone.id],
  );
  dbRun(db, "DELETE FROM graph_entity WHERE id = ?", [gone.id]);
}
