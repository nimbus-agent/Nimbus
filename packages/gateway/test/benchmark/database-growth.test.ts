import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SqliteEmbeddingPipeline } from "../../src/embedding/pipeline.ts";
import { VEC_AVAILABLE } from "../../src/embedding/testing/pipeline.test-helpers.ts";
import type { Embedder, IndexedItem } from "../../src/embedding/types.ts";
import { upsertIndexedItem } from "../../src/index/item-store.ts";
import { openMigratedMemoryDb } from "../../src/index/migrated-db-template.ts";

/**
 * A sync writes the items it has again and again. The database may grow with what is stored, not with
 * how often it was synced: 200 items, synced many times over the real write path (item, text search,
 * vectors), with every text changed, and longer or shorter, each time. What a change
 * leaves behind (old vectors, old search text) shows here. No clock is measured, so a slow runner changes nothing.
 */
const ITEMS = 200;
const DAYS = 12;

/** What the content takes: the pages in use, without the free ones that the next write takes. */
function usedBytes(db: Database): number {
  const read = (name: string): number =>
    Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0] ?? 0;
  return (read("page_count") - read("freelist_count")) * read("page_size");
}

let embedded = 0;
const embedder: Embedder = {
  model: "made-up",
  dims: 384,
  isLocal: true,
  embed: async (texts) => {
    embedded += texts.length;
    return texts.map((t) => new Float32Array(384).fill(1 / (1 + t.length)));
  },
};

test.skipIf(!VEC_AVAILABLE)(
  "syncing the same items again does not make the database grow",
  async () => {
    const db = openMigratedMemoryDb();
    try {
      const pipeline = new SqliteEmbeddingPipeline({
        db,
        embedder,
        // Small pieces, so that a text of a few hundred characters has several.
        chunkOptions: { maxChunkTokens: 32, overlapTokens: 0 },
      });
      const stored = db.query(
        "SELECT id, service, type, title, body_preview FROM item WHERE id = ?",
      );
      const syncDay = async (day: number): Promise<number> => {
        for (let i = 0; i < ITEMS; i += 1) {
          const text = `day ${String(day).padStart(3, "0")} of item ${String(i).padStart(4, "0")}, `;
          // Longer, then shorter: another number of vectors per item than the day before.
          const body = text.repeat(day % 2 === 0 ? 4 : 16);
          const at = 1_700_000_000_000 + day;
          upsertIndexedItem(db, {
            service: "github",
            type: "issue",
            externalId: String(i),
            title: `Issue ${String(i)}`,
            body,
            url: null,
            canonicalUrl: null,
            modifiedAt: at,
            authorId: null,
            metadata: { state: "open" },
            pinned: false,
            syncedAt: at,
          });
          // As the scheduler does for each item that a sync writes.
          await pipeline.embedItem(stored.get(`github:${String(i)}`) as IndexedItem);
        }
        return usedBytes(db);
      };

      const sizes: number[] = [];
      for (let day = 0; day < DAYS; day += 1) sizes.push(await syncDay(day));
      console.log(
        `[bench] database after each sync, MB: ${sizes.map((b) => (b / 1e6).toFixed(1)).join(" ")}`,
      );

      const count = (table: string): number =>
        (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(count("item")).toBe(ITEMS);
      // Every sync really stored new vectors for every item.
      expect(embedded).toBeGreaterThanOrEqual(ITEMS * DAYS);
      expect(count("embedding_chunk")).toBeGreaterThan(ITEMS);
      expect(count("vec_items_384")).toBe(count("embedding_chunk"));
      const early = Math.max(...sizes.slice(0, 4));
      const late = Math.max(...sizes.slice(-4));
      expect(late).toBeLessThan(early * 1.25);
    } finally {
      db.close();
    }
  },
  60_000,
);
