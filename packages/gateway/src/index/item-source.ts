import type { Database } from "bun:sqlite";

/** What the source said about a stored item: when it last changed there, and the address it is found by. */
export type ItemSource = { readonly modifiedAt: number; readonly canonicalUrl: string | null };

export function selectItemSource(db: Database, itemId: string): ItemSource | null {
  return db
    .query<ItemSource, [string]>(
      "SELECT modified_at AS modifiedAt, canonical_url AS canonicalUrl FROM item WHERE id = ?",
    )
    .get(itemId);
}
