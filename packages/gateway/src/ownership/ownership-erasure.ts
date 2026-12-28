import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";

/**
 * Who owns which file, directory and service is worked out from the blame lines, with the commit authors' names and
 * emails, so an owner's delete of those lines takes it too. The next ownership pass works it out again from what is
 * indexed then. The authors' own nodes go with the people nothing leads to (`graph/service-nodes.ts`).
 */
export function eraseOwnershipGraph(db: Database): void {
  dbRun(db, "DELETE FROM graph_relation WHERE type IN ('owns', 'contains')");
  dbRun(db, "DELETE FROM graph_entity WHERE type = 'directory'");
  dbRun(
    db,
    `DELETE FROM graph_entity WHERE type = 'source_file'
       AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.from_id = graph_entity.id)
       AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.to_id = graph_entity.id)`,
  );
}
