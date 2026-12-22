import { Database } from "bun:sqlite";
import { beforeEach } from "bun:test";
import { markExtracted, setConfidence, upsertCandidate } from "../../decisions/decision-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { BUILTIN_SOURCE_MAPPING } from "../../sources/source-mapping.ts";

export function runMigrations(db: Database): void {
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
}

export const PASS_STATE = {
  watermarkMs: 2_000,
  watermarkId: "z",
  lastPassAt: 1_000,
  lastPassNew: 1,
  scannedItems: 1,
};

// `sinceMs` is a DURATION looking back from now, so a window wider than the
// current epoch reaches these 1970-era fixtures. `sinceMs: 0` means "the last
// zero milliseconds" — it excludes everything, which is exactly the ambiguity
// that let the CLI↔agent unit mismatch survive.
export const ALL_TIME_MS = 4_000_000_000_000;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupDecisionsTests() {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
  });

  function extracted(
    id: string,
    decidedAt: number,
    confidence: number,
    extractionSource: "llm" | "snippet" = "llm",
  ): void {
    upsertCandidate(db, {
      id,
      sourceItemId: `item-${id}`,
      cueTier: "explicit",
      cueText: "we decided",
      priority: 0.5,
      decidedAt,
      nowMs: 1_000,
    });
    markExtracted(
      db,
      id,
      {
        statement: `Decision ${id}`,
        rationale: "because",
        alternatives: ["alt"],
        extractionSource,
      },
      1_000,
    );
    setConfidence(db, id, confidence, false, 1_000, null);
  }

  function seedItem(id: string, service: string, type: string, metadata: string | null): void {
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [id, service, type, id, `item ${id}`, 1_000, 1_000, metadata],
    );
  }

  const ctx = () => ({ db, notify: () => {}, sessionId: "s1", mapping: BUILTIN_SOURCE_MAPPING });

  return {
    get db() {
      return db;
    },
    extracted,
    seedItem,
    ctx,
  };
}
