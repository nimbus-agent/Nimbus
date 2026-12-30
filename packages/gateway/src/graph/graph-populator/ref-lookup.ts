/** Finding the issue and commit entities that a reference in text points at. */

import type { Database } from "bun:sqlite";
import { itemPrimaryKey } from "../../index/item-key.ts";
import type { IssueRefs, MondayItemRef } from "../graph-refs.ts";

/**
 * I-3 fast path: try the two REAL, indexed `external_id` shapes a numeric
 * ref can resolve to before falling back to a metadata scan. Both are exact
 * primary-key lookups (`graph_entity` is unique-indexed on `external_id`),
 * so this is O(log n) regardless of how many issues are indexed:
 *   - `${repo}#issue-${n}` — GitHub issues (`connectors/github-sync/issue-row.ts`
 *     `upsertFromIssue`; GitHub's PRs and issues share one number space, so
 *     issues are namespaced under `#issue-<n>` to avoid colliding with a PR
 *     indexed as plain `${repo}#${n}`).
 *   - `${repo}#${n}` — GitLab issues (`connectors/_lib/gitlab/events.ts`).
 * Returns `undefined` when neither shape matches, so the caller falls
 * through to the metadata scan (still required for correctness — a repo
 * that indexes issues under neither shape, or where the ref's number
 * doesn't line up 1:1 with either flat key, only resolves that way).
 */
function findIssueByIndexedExternalId(
  db: Database,
  service: string,
  repoFull: string,
  n: number,
): string | undefined {
  const githubExt = itemPrimaryKey(service, `${repoFull}#issue-${n}`);
  const githubRow = db
    .query("SELECT id FROM graph_entity WHERE type = 'issue' AND external_id = ? LIMIT 1")
    .get(githubExt) as { id?: string } | null;
  if (githubRow?.id !== undefined) return githubRow.id;

  const gitlabExt = itemPrimaryKey(service, `${repoFull}#${n}`);
  const gitlabRow = db
    .query("SELECT id FROM graph_entity WHERE type = 'issue' AND external_id = ? LIMIT 1")
    .get(gitlabExt) as { id?: string } | null;
  return gitlabRow?.id;
}

/**
 * Resolve a PR/message reference to an existing `issue` graph entity.
 * Numeric refs are scoped to the referring item's own repo and service —
 * `#4` means a different issue in a different repo. Ticket keys are
 * service-agnostic, since the tracker is usually not the forge.
 *
 * Numeric refs try the indexed `external_id` shapes first
 * (`findIssueByIndexedExternalId`) — an exact-match lookup against
 * `graph_entity`'s unique index, ~3000x cheaper than the fallback below at
 * realistic issue counts (measured 0.002ms vs 5.8ms/ref). Only when NEITHER
 * indexed shape matches does this fall back to matching against the
 * referenced item's own `metadata.number` + `metadata.repo` (a sub-select/join
 * against `item`, since `graph_entity` itself carries no item metadata) —
 * this scan is what originally replaced a forge-agnostic `<repo>#<n>` guess,
 * which collides with GitHub's shared PR/issue number space; it stays as the
 * correctness fallback for any repo/ref combination the two indexed shapes
 * don't cover.
 */
export function findIssueEntityIds(
  db: Database,
  service: string,
  repoFull: string | undefined,
  refs: IssueRefs,
): string[] {
  const ids: string[] = [];

  // In Azure DevOps a bare #12 is a ticket of the organization, whatever the repository.
  const ownNumbers = service === "azure_devops" ? refs.numeric : [];
  if (repoFull !== undefined && ownNumbers.length === 0) {
    for (const n of refs.numeric) {
      const indexedId = findIssueByIndexedExternalId(db, service, repoFull, n);
      if (indexedId !== undefined) {
        ids.push(indexedId);
        continue;
      }

      const metaRow = db
        .query(
          `SELECT e.id AS id
             FROM graph_entity e
             JOIN item i ON i.id = e.external_id
            WHERE e.type = 'issue'
              AND e.service = ?
              AND json_extract(i.metadata, '$.number') = ?
              AND json_extract(i.metadata, '$.repo') = ?
            LIMIT 1`,
        )
        .get(service, n, repoFull) as { id?: string } | null;
      if (metaRow?.id !== undefined) ids.push(metaRow.id);
    }
  }

  for (const key of refs.ticketKeys) {
    // If two different trackers both use the ticket key (e.g. two services
    // each with a "NIM-88"), `id` is a SHA-256 hash, so `ORDER BY id ASC`
    // picks a winner arbitrarily rather than by any meaningful precedence.
    //
    // The `LIKE '%:' || ?` pattern is injection-safe only because
    // `TICKET_KEY_RE` (graph-refs.ts) cannot emit `%` or `_` — its charset
    // is `[A-Z][A-Z0-9]{1,9}-\d+`. If that regex is ever loosened to allow
    // those characters, this LIKE clause would silently start producing
    // false matches.
    const row = db
      .query(
        `SELECT id FROM graph_entity
          WHERE type = 'issue' AND (external_id = ? OR external_id LIKE '%:' || ?)
          ORDER BY id ASC LIMIT 1`,
      )
      .get(key, key) as { id?: string } | null;
    if (row?.id !== undefined) ids.push(row.id);
  }

  ids.push(...findAzureTicketEntityIds(db, [...refs.azureTickets, ...ownNumbers]));
  return Array.from(new Set(ids));
}

/** The indexed Azure DevOps tickets of these numbers: a number is unique in the connected organization. */
export function findAzureTicketEntityIds(db: Database, numbers: readonly number[]): string[] {
  return numbers.flatMap((n) => {
    const row = db
      .query("SELECT id FROM graph_entity WHERE type = 'issue' AND external_id = ?")
      .get(itemPrimaryKey("azure_devops", String(n))) as { id: string } | null;
    return row === null ? [] : [row.id];
  });
}

/**
 * The indexed monday.com items a reference's address names: by id, and only when the row's own
 * `url` is on the same host, so another account's address links nothing.
 */
export function findMondayItemEntityIds(db: Database, refs: readonly MondayItemRef[]): string[] {
  const ids: string[] = [];
  for (const { host, itemId } of refs) {
    const prefix = `https://${host}/`;
    const row = db
      .query(
        `SELECT e.id AS id
           FROM item i
           JOIN graph_entity e ON e.type = 'issue' AND e.external_id = i.id
          WHERE i.id = ? AND substr(i.url, 1, ?) = ?`,
      )
      .get(itemPrimaryKey("monday", itemId), prefix.length, prefix) as { id?: string } | null;
    if (row?.id !== undefined) ids.push(row.id);
  }
  return ids;
}

/**
 * Resolve commit SHAs to `commit` entities by their `<service>:<sha>` external id.
 *
 * The extracted string is treated as a PREFIX of the stored SHA, anchored to the
 * start of the SHA portion. This is load-bearing: commits are indexed with full
 * 40-character SHAs, but people cite them in chat as 7-character short SHAs — the
 * exact case `COMMIT_SHA_RE`'s `{7,40}` bound exists to catch. An exact-suffix
 * match (`LIKE '%:' || ?`) matches only full-length SHAs and silently emits
 * nothing for every realistic short-SHA mention.
 *
 * When a short prefix is ambiguous across services the tie-break is arbitrary,
 * the same limitation `findIssueEntityIds` carries for duplicate ticket keys.
 */
export function findCommitEntityIds(db: Database, shas: readonly string[]): string[] {
  const ids: string[] = [];
  for (const sha of shas) {
    const row = db
      .query(
        `SELECT id FROM graph_entity
          WHERE type = 'commit'
            AND substr(external_id, instr(external_id, ':') + 1) LIKE ? || '%'
          ORDER BY id ASC LIMIT 1`,
      )
      .get(sha) as { id?: string } | null;
    if (row?.id !== undefined) ids.push(row.id);
  }
  return ids;
}
