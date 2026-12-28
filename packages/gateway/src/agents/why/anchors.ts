/** The tickets a pull request resolves. */

import type { Database } from "bun:sqlite";

type TicketRow = {
  entityId: string;
  key: string;
  title: string;
  url: string | null;
  modifiedAt: number;
};

/** Both endpoints type-scoped: `resolves` is polysemous (also emitted person → incident). */
export function ticketRowsForPr(db: Database, prEntityId: string): TicketRow[] {
  const rows = db
    .query(
      `SELECT ie.id AS entity_id, i.external_id AS key, i.title AS title, i.url AS url,
              i.modified_at AS modified_at
         FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id AND pe.type = 'pr'
         JOIN graph_entity ie ON ie.id = r.to_id   AND ie.type = 'issue'
         JOIN item i ON i.id = ie.external_id
        WHERE r.from_id = ? AND r.type = 'resolves'
        LIMIT 10`,
    )
    .all(prEntityId) as Array<{
    entity_id: string;
    key: string;
    title: string;
    url: string | null;
    modified_at: number;
  }>;
  return rows.map((r) => ({
    entityId: r.entity_id,
    key: r.key,
    title: r.title,
    url: r.url,
    modifiedAt: r.modified_at,
  }));
}
