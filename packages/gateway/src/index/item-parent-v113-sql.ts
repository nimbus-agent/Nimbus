/**
 * V113 - `item.parent_item_id` (Phase 8.5, reviews you receive).
 *
 * A nullable link from a review or comment row to its pull request's item id (`itemPrimaryKey(service,
 * prExternalId)`). It is a plain column, not a foreign key: `item` is not an FK parent anywhere. The partial
 * index serves `listChildItems` (`index/item-children.ts`) and the one-level child delete in
 * `deleteItemByPrimaryKey`; rows without a parent, nearly all of them, stay out of it.
 *
 * The same step clears `resolve_key` on every existing `review` row. A review's URL is its pull request's URL
 * plus a fragment, and the resolve key drops the fragment, so each review shared its pull request's key and
 * `items.resolve` answered "ambiguous" for any pull request the owner reviewed. From V113 a row with a parent
 * is written keyless (`upsertIndexedItem`); rows written before it get no parent backfill.
 *
 * The `ALTER` is guarded by a column probe in the step (`migrations/column-steps.ts`); the index and the
 * `UPDATE` are idempotent, so the step is re-runnable.
 */
export const ITEM_PARENT_V113_DESCRIPTION = "item parent link (Phase 8.5, reviews you receive)";

export const ITEM_PARENT_V113_ALTER_SQL = "ALTER TABLE item ADD COLUMN parent_item_id TEXT";

export const ITEM_PARENT_V113_SQL: readonly string[] = [
  "CREATE INDEX IF NOT EXISTS idx_item_parent ON item(parent_item_id) WHERE parent_item_id IS NOT NULL",
  "UPDATE item SET resolve_key = NULL WHERE type = 'review' AND resolve_key IS NOT NULL",
];
