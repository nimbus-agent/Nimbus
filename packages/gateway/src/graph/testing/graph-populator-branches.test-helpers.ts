import type { Database } from "bun:sqlite";

export function countEntities(db: Database, type: string): number {
  const row = db.query("SELECT COUNT(*) AS c FROM graph_entity WHERE type = ?").get(type) as {
    c: number;
  };
  return row.c;
}

export function countRelations(db: Database, relType: string): number {
  const row = db.query("SELECT COUNT(*) AS c FROM graph_relation WHERE type = ?").get(relType) as {
    c: number;
  };
  return row.c;
}
