import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";

export function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export const HOUR = 60 * 60 * 1000;

export function correlations(db: Database): Array<{ from: string; to: string }> {
  return db
    .query(
      `SELECT f.type || ':' || f.external_id AS "from",
              t.type || ':' || t.external_id AS "to"
         FROM graph_relation r
         JOIN graph_entity f ON f.id = r.from_id
         JOIN graph_entity t ON t.id = r.to_id
        WHERE r.type = 'correlates_with'
        ORDER BY "from", "to"`,
    )
    .all() as Array<{ from: string; to: string }>;
}
