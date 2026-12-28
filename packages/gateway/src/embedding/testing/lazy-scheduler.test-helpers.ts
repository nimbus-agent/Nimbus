import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../../index/sqlite-vec-load.ts";
import type { Embedder } from "../types.ts";

function vecAvailable(): boolean {
  const d = new Database(":memory:");
  tryLoadSqliteVec(d);
  const ok = isVecLoaded(d);
  d.close();
  return ok;
}
export const VEC_AVAILABLE = vecAvailable();

// `isLocal` is DECLARED here, never inferred from the model string. Inference (the previous
// shape: `!model.startsWith("openai:")`) is exactly what this branch's invariant forbids in
// production code -- locality must be declared, never guessed from a vendor name, because a
// wrong `true` is silent: no ledger row, no error, and `nimbus prove` reports a clean zero over
// real outbound traffic. A fixture that infers would silently misclassify a future non-OpenAI
// remote model (`anthropic:`, `voyage:`, a proxy URL) as local.
export function fakeEmbedder(model: string, dims: number, isLocal: boolean): Embedder {
  return {
    model,
    dims,
    isLocal,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((_, i) => {
        const v = new Float32Array(dims);
        v[0] = i + 1;
        return v;
      });
    },
  };
}

type Harness = {
  db: Database;
  dataDir: string;
  toml: { chunkTokens: number; chunkOverlapTokens: number; backfillBatchSize: number };
  cleanup: () => void;
};

export function makeHarness(opts: { migrateTo: number }): Harness {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-lazy-scheduler-"));
  const db = new Database(join(dir, "nimbus.db"));
  if (opts.migrateTo > 0) {
    runIndexedSchemaMigrations(db, opts.migrateTo);
  }
  return {
    db,
    dataDir: dir,
    toml: { chunkTokens: 200, chunkOverlapTokens: 20, backfillBatchSize: 50 },
    cleanup: () => {
      db.close();
      try {
        // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
        // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
        // #973). Do NOT turn this back into a blocking retry.
        rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
      } catch {
        /* Windows file-handle race */
      }
    },
  };
}

export function insertItem(db: Database, id: string, type = "doc"): void {
  const now = Date.now();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
     VALUES (?, 'unit', ?, ?, 'title', 'body', ?, ?)`,
    [id, type, id, now, now],
  );
}

export const silentLogger = pino({ level: "silent" });
