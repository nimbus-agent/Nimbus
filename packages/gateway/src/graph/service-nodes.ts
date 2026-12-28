import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";

const NOTHING_POINTS_AT_IT =
  "NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.to_id = graph_entity.id)";
const NO_RELATION_LEFT = `${NOTHING_POINTS_AT_IT}
  AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.from_id = graph_entity.id)`;

/**
 * After a service's items and people are gone: every other node it wrote, names included. An item can write more than
 * the node of its own id (a commit's folder, a package, a channel), so deleting the items leaves those. Three kinds
 * other sources name too, and one of them that is still tied to something stays: a repository (a local folder tracks
 * it), a data model (a dashboard or a test refers to it by its key) and a person.
 */
export function eraseGraphNodesOfService(db: Database, service: string): void {
  // Its data models become the bare references other sources write: the key, without this service's title and lineage.
  dbRun(
    db,
    `DELETE FROM graph_relation WHERE type = 'derived_from'
       AND from_id IN (SELECT id FROM graph_entity WHERE type = 'data_model' AND service = ?)`,
    [service],
  );
  dbRun(
    db,
    `UPDATE graph_entity SET label = external_id, service = NULL, metadata = NULL
      WHERE type = 'data_model' AND service = ?`,
    [service],
  );
  dbRun(db, "DELETE FROM graph_entity WHERE service = ? AND type NOT IN ('person', 'repo')", [
    service,
  ]);
  dbRun(db, `DELETE FROM graph_entity WHERE type = 'repo' AND ${NOTHING_POINTS_AT_IT}`);
  dbRun(
    db,
    `DELETE FROM graph_entity WHERE type = 'data_model' AND service IS NULL AND ${NO_RELATION_LEFT}`,
  );
  dbRun(
    db,
    `DELETE FROM graph_entity WHERE type = 'person' AND ${NO_RELATION_LEFT}
       AND (service = ? OR NOT EXISTS (SELECT 1 FROM person p WHERE p.id = graph_entity.external_id))`,
    [service],
  );
}
