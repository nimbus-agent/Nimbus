/**
 * BUG-01: a database migrated while sqlite-vec could not load (ledger rows 6 and 30 say
 * "sqlite-vec unavailable") never got `vec_items_384` / `vec_items_1536`, and nothing created them
 * later, so every embed failed with "no such table" and the backfill spun forever. These build that
 * exact database, then load sqlite-vec and prove the boot-time ensure step repairs it.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { verifyIndex } from "../db/verify.ts";
import { SqliteEmbeddingPipeline } from "../embedding/pipeline.ts";
import type { Embedder } from "../embedding/types.ts";
import { upsertIndexedItem } from "./item-store.ts";
import {
  maxRegisteredIndexedSchemaVersion,
  runIndexedSchemaMigrations,
} from "./migrations/runner.ts";
import { readIndexedUserVersion } from "./migrations/schema-refusal.ts";
import {
  ensureSqliteVecForConnection,
  resetVecLoadFailureForTest,
  tryLoadSqliteVec,
} from "./sqlite-vec-load.ts";
import { healVecTables, missingVecTables } from "./vec-tables-heal.ts";

const VEC_AVAILABLE = ((): boolean => {
  const probe = new Database(":memory:");
  const ok = tryLoadSqliteVec(probe);
  probe.close();
  resetVecLoadFailureForTest();
  return ok;
})();

afterEach(() => {
  resetVecLoadFailureForTest();
});

function tableNames(db: Database): string[] {
  return (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((r) => r.name);
}

/** Migrated to the newest schema on a connection that could not load sqlite-vec, then able to. */
function legacyNoVecDb(): Database {
  const db = new Database(":memory:");
  const realLoad = db.loadExtension.bind(db);
  db.loadExtension = (): void => {
    throw new Error("extension loading is disabled for this connection");
  };
  runIndexedSchemaMigrations(db, maxRegisteredIndexedSchemaVersion());
  db.loadExtension = realLoad;
  resetVecLoadFailureForTest();
  return db;
}

function seedItems(db: Database, n: number): void {
  const now = Date.now();
  for (let i = 0; i < n; i += 1) {
    upsertIndexedItem(db, {
      service: "github",
      type: "issue",
      externalId: `i${String(i)}`,
      title: `title ${String(i)}`,
      bodyPreview: `body ${String(i)}`,
      modifiedAt: now + i,
      syncedAt: now,
    });
  }
}

function embedder(failing: boolean): Embedder {
  return {
    model: "Xenova/all-MiniLM-L6-v2",
    dims: 384,
    isLocal: true,
    async embed(texts) {
      if (failing) {
        throw new Error("provider down");
      }
      return texts.map(() => new Float32Array(384).fill(0.01));
    },
  };
}

function vecFinding(db: Database): { status: string; detail?: string | undefined } | undefined {
  return verifyIndex(db, maxRegisteredIndexedSchemaVersion()).findings.find(
    (f) => f.label === "vec_rowid_mismatch",
  );
}

describe.skipIf(!VEC_AVAILABLE)("vec table self-heal", () => {
  test("a no-vec database has no vec tables; ensureSqliteVecForConnection recreates both", () => {
    const db = legacyNoVecDb();
    try {
      expect(tableNames(db).filter((t) => t.startsWith("vec_items"))).toEqual([]);
      const uv = readIndexedUserVersion(db);
      expect(missingVecTables(db, uv)).toEqual(["vec_items_384", "vec_items_1536"]);

      expect(ensureSqliteVecForConnection(db, uv)).toBe(true);

      const tables = tableNames(db);
      expect(tables).toContain("vec_items_384");
      expect(tables).toContain("vec_items_1536");
      expect(missingVecTables(db, uv)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("is idempotent and creates nothing when the tables exist", () => {
    const db = legacyNoVecDb();
    try {
      tryLoadSqliteVec(db);
      const uv = readIndexedUserVersion(db);
      expect(healVecTables(db, uv).created).toEqual(["vec_items_384", "vec_items_1536"]);
      expect(healVecTables(db, uv)).toEqual({ created: [], missing: [] });
    } finally {
      db.close();
    }
  });

  test("chunk rows that pointed at a vec row that never existed are deleted for re-embedding", () => {
    const db = legacyNoVecDb();
    try {
      seedItems(db, 1);
      const id = (db.query("SELECT id FROM item LIMIT 1").get() as { id: string }).id;
      db.run(
        `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
         VALUES (?, 0, 'x', NULL, 'm', 384, 1), (?, 1, 'y', 77, 'm', 384, 1)`,
        [id, id],
      );
      tryLoadSqliteVec(db);
      healVecTables(db, readIndexedUserVersion(db));
      const left = db.query("SELECT COUNT(*) AS c FROM embedding_chunk").get() as { c: number };
      expect(left.c).toBe(0);
    } finally {
      db.close();
    }
  });

  test("the dim-aware delete trigger is installed, so deleting a chunk cascades to the vec row", async () => {
    const db = legacyNoVecDb();
    try {
      seedItems(db, 1);
      ensureSqliteVecForConnection(db, readIndexedUserVersion(db));
      const pipeline = new SqliteEmbeddingPipeline({ db, embedder: embedder(false) });
      await pipeline.backfillAll();
      const vecCount = (): number =>
        (db.query("SELECT COUNT(*) AS c FROM vec_items_384").get() as { c: number }).c;
      expect(vecCount()).toBeGreaterThanOrEqual(1);
      db.run("DELETE FROM embedding_chunk");
      expect(vecCount()).toBe(0);
    } finally {
      db.close();
    }
  });

  test("after healing, the backfill embeds every item and done never exceeds total", async () => {
    const db = legacyNoVecDb();
    try {
      seedItems(db, 5);
      ensureSqliteVecForConnection(db, readIndexedUserVersion(db));
      const pipeline = new SqliteEmbeddingPipeline({
        db,
        embedder: embedder(false),
        backfillBatchSize: 2,
      });
      const progress: Array<[number, number]> = [];
      await pipeline.backfillAll((done, total) => progress.push([done, total]));
      expect(progress.at(-1)).toEqual([5, 5]);
      for (const [done, total] of progress) {
        expect(done).toBeLessThanOrEqual(total);
      }
      const embedded = db
        .query("SELECT COUNT(DISTINCT item_id) AS c FROM embedding_chunk")
        .get() as {
        c: number;
      };
      expect(embedded.c).toBe(5);
      expect(vecFinding(db)?.status).toBe("ok");
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)("backfill termination", () => {
  test("without vec tables an all-failing batch aborts the pass with the reason", async () => {
    const db = legacyNoVecDb();
    try {
      seedItems(db, 3);
      // sqlite-vec is loaded on this connection but the tables were NOT healed: the pre-fix state.
      tryLoadSqliteVec(db);
      const pipeline = new SqliteEmbeddingPipeline({
        db,
        embedder: embedder(false),
        backfillBatchSize: 10,
      });
      const progress: Array<[number, number]> = [];
      await expect(pipeline.backfillAll((d, t) => progress.push([d, t]))).rejects.toThrow(
        /aborted: all 3 items in a batch failed.*vec_items_384/,
      );
      expect(progress).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a provider outage aborts rather than looping", async () => {
    const db = legacyNoVecDb();
    try {
      seedItems(db, 4);
      ensureSqliteVecForConnection(db, readIndexedUserVersion(db));
      const pipeline = new SqliteEmbeddingPipeline({
        db,
        embedder: embedder(true),
        backfillBatchSize: 2,
      });
      await expect(pipeline.backfillAll()).rejects.toThrow(/provider down/);
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)("db verify on a database missing its vec tables", () => {
  test("FAILS (not ok/skipped) when sqlite-vec is loadable and items exist", () => {
    const db = legacyNoVecDb();
    try {
      seedItems(db, 1);
      tryLoadSqliteVec(db);
      const finding = vecFinding(db);
      expect(finding?.status).toBe("fail");
      expect(finding?.detail).toContain("vec_items_384 is missing");
      expect(finding?.detail).toContain("vec_items_1536 is missing");
    } finally {
      db.close();
    }
  });

  test("compares each dimension against its own chunks", () => {
    const db = legacyNoVecDb();
    try {
      seedItems(db, 1);
      ensureSqliteVecForConnection(db, readIndexedUserVersion(db));
      const id = (db.query("SELECT id FROM item LIMIT 1").get() as { id: string }).id;
      db.run("INSERT INTO vec_items_1536(rowid, embedding) VALUES (1, vec_f32(?))", [
        new Float32Array(1536),
      ]);
      db.run(
        `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
         VALUES (?, 0, 'x', 1, 'oa', 1536, 1)`,
        [id],
      );
      expect(vecFinding(db)?.status).toBe("ok");
    } finally {
      db.close();
    }
  });
});
