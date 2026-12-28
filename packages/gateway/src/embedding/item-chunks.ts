import type { Database } from "bun:sqlite";

import { dbRun, dbTransaction } from "../db/write.ts";
import { type ChunkOptions, chunkText, itemTextForEmbedding } from "./chunker.ts";
import type { IndexedItem } from "./types.ts";

/** Where one embedder writes: its vector table (a fixed name, never input), model and dimensions. */
export interface ChunkTarget {
  readonly vecTable: string;
  readonly model: string;
  readonly dims: number;
}

interface StoredChunk {
  readonly id: number;
  readonly chunk_index: number;
  readonly chunk_text: string;
  readonly vec_rowid: number | null;
  readonly model: string;
  readonly dims: number;
}

export function itemPieces(
  item: Pick<IndexedItem, "title" | "body_preview">,
  options: Partial<ChunkOptions> | undefined,
): string[] {
  return chunkText(itemTextForEmbedding(item), options);
}

function storedChunks(db: Database, itemId: string): StoredChunk[] {
  return db
    .query(
      `SELECT id, chunk_index, chunk_text, vec_rowid, model, dims
       FROM embedding_chunk WHERE item_id = ? ORDER BY chunk_index`,
    )
    .all(itemId) as StoredChunk[];
}

function hasVector(db: Database, target: ChunkTarget, chunk: StoredChunk): boolean {
  return (
    chunk.dims === target.dims &&
    chunk.vec_rowid !== null &&
    db.query(`SELECT rowid FROM ${target.vecTable} WHERE rowid = ?`).get(chunk.vec_rowid) !== null
  );
}

/** Whether the item is stored with exactly these texts, by this model, each with its vector. */
export function chunksAreCurrent(
  db: Database,
  target: ChunkTarget,
  itemId: string,
  pieces: readonly string[],
): boolean {
  const stored = storedChunks(db, itemId);
  return (
    stored.length === pieces.length &&
    stored.every(
      (chunk, i) =>
        chunk.chunk_index === i &&
        chunk.chunk_text === pieces[i] &&
        chunk.model === target.model &&
        hasVector(db, target, chunk),
    )
  );
}

/** Whether the item still has the text and the kind that were embedded. */
function isUnchanged(
  db: Database,
  item: IndexedItem,
  pieces: readonly string[],
  options: Partial<ChunkOptions> | undefined,
): boolean {
  const row = db
    .query("SELECT id, service, type, title, body_preview FROM item WHERE id = ?")
    .get(item.id) as IndexedItem | null;
  if (row === null || row.service !== item.service || row.type !== item.type) return false;
  const now = itemPieces(row, options);
  return now.length === pieces.length && now.every((piece, i) => piece === pieces[i]);
}

function insertVector(db: Database, target: ChunkTarget, vector: Float32Array): number {
  const max = db.query(`SELECT COALESCE(MAX(rowid), 0) AS m FROM ${target.vecTable}`).get() as {
    m: number | bigint;
  };
  const rowid = Number(max.m) + 1;
  dbRun(db, `INSERT INTO ${target.vecTable}(rowid, embedding) VALUES (?, vec_f32(?))`, [
    BigInt(rowid),
    new Float32Array(vector),
  ]);
  return rowid;
}

export interface EmbeddedItem {
  readonly item: IndexedItem;
  readonly pieces: readonly string[];
  readonly vectors: readonly Float32Array[];
  readonly chunkOptions: Partial<ChunkOptions> | undefined;
}

/**
 * Stores what was embedded, in place where the item has a chunk of these dimensions already: a vector
 * that is deleted and inserted again leaves its old slot in the vector table unused.
 *
 * Writes nothing and returns false when the item changed or went away while its text was being
 * embedded. Whatever changed it has scheduled its own embedding, or (a depth downgrade) erased the
 * text, which must not come back.
 */
export function storeItemChunks(
  db: Database,
  target: ChunkTarget,
  embedded: EmbeddedItem,
): boolean {
  const { item, pieces, vectors, chunkOptions } = embedded;
  return dbTransaction(db, () => {
    if (!isUnchanged(db, item, pieces, chunkOptions)) return false;
    const reusable = new Map<number, StoredChunk>();
    for (const chunk of storedChunks(db, item.id)) {
      if (chunk.chunk_index < pieces.length && hasVector(db, target, chunk)) {
        reusable.set(chunk.chunk_index, chunk);
      } else {
        // The triggers on `embedding_chunk` (V30) delete its vector, whichever table holds it.
        dbRun(db, "DELETE FROM embedding_chunk WHERE id = ?", [chunk.id]);
      }
    }
    const now = Date.now();
    for (const [i, text] of pieces.entries()) {
      const vector = vectors[i];
      if (vector === undefined) throw new Error(`missing vector for chunk ${String(i)}`);
      const old = reusable.get(i);
      if (old === undefined) {
        const rowid = insertVector(db, target, vector);
        dbRun(
          db,
          `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [item.id, i, text, rowid, target.model, target.dims, now],
        );
      } else {
        dbRun(db, `UPDATE ${target.vecTable} SET embedding = vec_f32(?) WHERE rowid = ?`, [
          new Float32Array(vector),
          old.vec_rowid,
        ]);
        dbRun(
          db,
          "UPDATE embedding_chunk SET chunk_text = ?, model = ?, embedded_at = ? WHERE id = ?",
          [text, target.model, now, old.id],
        );
      }
    }
    return true;
  });
}
