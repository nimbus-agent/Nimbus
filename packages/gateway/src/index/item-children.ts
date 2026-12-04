import type { Database } from "bun:sqlite";

/**
 * Child rows of an indexed item: the reviews and comments linked to their pull request through
 * `item.parent_item_id` (V113). Kept out of `item-store.ts`, which is at its size limit.
 *
 * Every read here is scoped to one service. A parent id names a row of one service, and a row of another
 * service that happens to carry the same `parent_item_id` is not that row's child: listing or deleting it
 * would let one connector reach into another's rows.
 */

export type ChildItemRef = { id: string; externalId: string; type: string };

/** The direct children of `parentId` in `service` with one of `types`, oldest `modified_at` first. */
export function listChildItems(
  db: Database,
  service: string,
  parentId: string,
  types: readonly string[],
): ChildItemRef[] {
  if (types.length === 0) return [];
  const marks = types.map(() => "?").join(", ");
  return db
    .query<ChildItemRef, string[]>(
      `SELECT id, external_id AS externalId, type FROM item
        WHERE parent_item_id = ? AND service = ? AND type IN (${marks})
        ORDER BY modified_at ASC, id ASC`,
    )
    .all(parentId, service, ...types);
}

/**
 * The ids of every direct child of `parentId` in `service`, whatever its type, for the parent delete in
 * `deleteItemByPrimaryKey`. A row whose parent is itself is not its own child, so it is left out.
 */
export function listDirectChildIds(db: Database, service: string, parentId: string): string[] {
  return db
    .query<{ id: string }, [string, string, string]>(
      "SELECT id FROM item WHERE parent_item_id = ? AND service = ? AND id <> ? ORDER BY id",
    )
    .all(parentId, service, parentId)
    .map((r) => r.id);
}

/** A review, verdict or comment row as `items.reviews` reads it. */
export type ReviewChildRow = {
  id: string;
  type: string;
  url: string | null;
  body: string | null;
  authorId: string | null;
  metadata: string;
  modifiedAt: number;
};

export const REVIEWS_READ_LIMIT = 100;
export const COMMENTS_READ_LIMIT = 500;

const REVIEW_CHILD_COLUMNS = `id, type, url, COALESCE(body, body_preview) AS body, author_id AS authorId,
  metadata, modified_at AS modifiedAt`;

/**
 * The newest 100 `review` and `reviewer_state` children of a pull request, returned oldest first, and
 * whether more exist (one extra row is read to know). The order and tie-break (`modified_at`, then `id`)
 * match `listCommentRows`. A comment-free read of `item.parent_item_id`, scoped to the pull request's own
 * service.
 */
export function listReviewRows(
  db: Database,
  service: string,
  parentId: string,
): { rows: ReviewChildRow[]; truncated: boolean } {
  const newest = db
    .query<ReviewChildRow, [string, string, number]>(
      `SELECT ${REVIEW_CHILD_COLUMNS} FROM item
        WHERE parent_item_id = ? AND service = ? AND type IN ('review', 'reviewer_state')
        ORDER BY modified_at DESC, id DESC LIMIT ?`,
    )
    .all(parentId, service, REVIEWS_READ_LIMIT + 1);
  const truncated = newest.length > REVIEWS_READ_LIMIT;
  return { rows: newest.slice(0, REVIEWS_READ_LIMIT).reverse(), truncated };
}

/**
 * The newest 500 `review_comment` children of a pull request, returned oldest first, and whether more
 * exist. One extra row is read to know.
 */
export function listCommentRows(
  db: Database,
  service: string,
  parentId: string,
): { rows: ReviewChildRow[]; truncated: boolean } {
  const newest = db
    .query<ReviewChildRow, [string, string, number]>(
      `SELECT ${REVIEW_CHILD_COLUMNS} FROM item
        WHERE parent_item_id = ? AND service = ? AND type = 'review_comment'
        ORDER BY modified_at DESC, id DESC LIMIT ?`,
    )
    .all(parentId, service, COMMENTS_READ_LIMIT + 1);
  const truncated = newest.length > COMMENTS_READ_LIMIT;
  return { rows: newest.slice(0, COMMENTS_READ_LIMIT).reverse(), truncated };
}
