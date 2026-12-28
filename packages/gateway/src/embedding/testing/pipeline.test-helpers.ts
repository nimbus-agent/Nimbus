import { Database } from "bun:sqlite";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../../index/sqlite-vec-load.ts";
import type { Embedder } from "../types.ts";

function vecAvailable(): boolean {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  const ok = isVecLoaded(db);
  db.close();
  return ok;
}
export const VEC_AVAILABLE = vecAvailable();

export function mockEmbedder(dim: number, model: string): Embedder {
  return {
    model,
    dims: dim,
    isLocal: true,
    async embed(texts: string[]) {
      return texts.map(() => new Float32Array(dim).fill(0.01));
    },
  };
}

// `isLocal` is DECLARED here, never inferred from the model string -- inference (e.g.
// `!model.startsWith("openai:")`) is exactly the shape this branch's invariant forbids in
// production code (locality must be declared, not guessed from a vendor name), and a fixture
// that infers it would silently misclassify a future non-OpenAI remote model as local.
export function stubEmbedder(model: string, dims: number, isLocal: boolean): Embedder {
  return {
    model,
    dims,
    isLocal,
    async embed(texts) {
      return texts.map(() => new Float32Array(dims));
    },
  };
}

export function freshDb(): Database {
  const db = new Database(":memory:");
  if (!tryLoadSqliteVec(db)) {
    throw new Error("sqlite-vec required for these tests");
  }
  runIndexedSchemaMigrations(db, 30);
  return db;
}
