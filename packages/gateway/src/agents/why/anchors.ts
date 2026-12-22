/** The commit, pull request and tickets the lanes start from. */

import type { Database } from "bun:sqlite";
import type { PrForSha } from "./lane-types.ts";

const SHA_PORTION = "substr(external_id, instr(external_id, ':') + 1)";

// ---------------------------------------------------------------------------
// Shared lane helpers — self-contained duplicates of why-peek.ts's queries
// (see the task brief: why.ts must not import from why-peek.ts).
// ---------------------------------------------------------------------------

export function findCommitEntity(
  db: Database,
  sha: string,
  repoRoot: string,
): { id: string; label: string } | null {
  return db
    .query(
      `SELECT id, label FROM graph_entity
        WHERE type = 'commit' AND ${SHA_PORTION} = ?
        ORDER BY CASE WHEN json_extract(metadata, '$.repoRoot') = ? THEN 0 ELSE 1 END, id ASC
        LIMIT 1`,
    )
    .get(sha, repoRoot) as { id: string; label: string } | null;
}

// lane-census: scope=pr
export function findPrForSha(db: Database, sha: string): PrForSha | null {
  const row = db
    .query(
      `SELECT p.id AS entity_id,
              CAST(json_extract(i.metadata, '$.number') AS INTEGER) AS number,
              i.title AS title,
              i.url   AS url,
              i.modified_at AS modified_at
         FROM graph_relation r
         JOIN graph_entity c ON c.id = r.to_id   AND c.type = 'commit'
         JOIN graph_entity p ON p.id = r.from_id AND p.type = 'pr'
         JOIN item i ON i.id = p.external_id
        WHERE r.type = 'merged_as'
          AND substr(c.external_id, instr(c.external_id, ':') + 1) = ?
        LIMIT 1`,
    )
    .get(sha) as {
    entity_id: string;
    number: number | null;
    title: string;
    url: string | null;
    modified_at: number;
  } | null;
  return row === null
    ? null
    : {
        entityId: row.entity_id,
        number: row.number,
        title: row.title,
        url: row.url,
        modifiedAt: row.modified_at,
      };
}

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
