import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";

const NO_RELATION_LEFT = `
  AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.from_id = graph_entity.id)
  AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.to_id = graph_entity.id)`;

/**
 * After a service's items and people are gone: the repositories, channels and people that only they led to. Those
 * nodes are not items, so deleting the items leaves them, names included. One that anything else still points at
 * stays. Runs until nothing more goes: a node can be held only by another one that goes.
 */
export function deleteGraphOrphansOfService(db: Database, serviceId: string): void {
  let deleted: number;
  do {
    deleted =
      dbRun(db, `DELETE FROM graph_entity WHERE service = ? ${NO_RELATION_LEFT}`, [serviceId])
        .changes +
      dbRun(
        db,
        `DELETE FROM graph_entity WHERE type = 'person'
           AND NOT EXISTS (SELECT 1 FROM person p WHERE p.id = graph_entity.external_id)
           ${NO_RELATION_LEFT}`,
      ).changes;
  } while (deleted > 0);
}
