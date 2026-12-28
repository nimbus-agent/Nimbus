/**
 * V120 - an index on `item(author_id)`.
 *
 * `people.get` counts a person's items (`people/person-store.ts`), the person linker re-points one
 * person's items at another (`people/linker.ts`), and prune lists the authors still referenced
 * (`people/prune.ts`); each was a full scan of `item`. Partial, since most items (code symbols,
 * files) have no author: SQLite uses it for `author_id = ?`, which implies `author_id IS NOT NULL`.
 */
export const ITEM_AUTHOR_V120_DESCRIPTION = "index item(author_id) for people reads";

export const ITEM_AUTHOR_V120_SQL: readonly string[] = [
  "CREATE INDEX IF NOT EXISTS idx_item_author_id ON item(author_id) WHERE author_id IS NOT NULL",
];
