import type { Database } from "bun:sqlite";

/** The commit and the pull request a blamed line points at, as `why` and `why peek` both find them. */

const SHA_PORTION = "substr(external_id, instr(external_id, ':') + 1)";

export type PrForSha = {
  entityId: string;
  number: number | null;
  title: string;
  url: string | null;
  // `number | null`, not `number`: findPrForSha's own row always has one (the
  // `item.modified_at` column is NOT NULL), but resolvePrSubject's
  // WhyChangeSubject — the prUrl arm's source for this field — types it
  // nullable across every connector, so PrForSha must accept both.
  modifiedAt: number | null;
};

/** The commit entity of a sha, the one from this repository first. */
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
