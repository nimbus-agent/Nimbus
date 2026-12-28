import { Database } from "bun:sqlite";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../../index/sqlite-vec-load.ts";

function vecAvailable(): boolean {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  const ok = isVecLoaded(db);
  db.close();
  return ok;
}
export const VEC_AVAILABLE = vecAvailable();

export function freshDb(): Database {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  runIndexedSchemaMigrations(db, 30);
  return db;
}

/** Insert a single item + embedding_chunk + vec row (1536-dim). */
export function insertItem(
  db: Database,
  opts: {
    id: string;
    service: string;
    type: string;
    modifiedAt: number;
    chunkText: string;
    rowid: number;
    model: string;
  },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [opts.id, opts.service, opts.type, opts.id, "T", "B", opts.modifiedAt, opts.modifiedAt],
  );
  const v = new Float32Array(1536);
  v[0] = 1;
  db.run(`INSERT INTO vec_items_1536 (rowid, embedding) VALUES (?, vec_f32(?))`, [opts.rowid, v]);
  db.run(
    `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
     VALUES (?, 0, ?, ?, ?, 1536, ?)`,
    [opts.id, opts.chunkText, opts.rowid, opts.model, opts.modifiedAt],
  );
}
