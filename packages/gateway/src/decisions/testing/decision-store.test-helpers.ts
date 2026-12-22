import { Database } from "bun:sqlite";
import { beforeEach } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { upsertCandidate } from "../decision-store.ts";

export function runMigrations(db: Database): void {
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupDecisionStoreTests() {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
  });

  function candidate(id: string, priority: number, decidedAt = 1_000): void {
    upsertCandidate(db, {
      id,
      sourceItemId: `item-${id}`,
      cueTier: "explicit",
      cueText: "we decided",
      priority,
      decidedAt,
      nowMs: 5_000,
    });
  }

  return {
    get db() {
      return db;
    },
    candidate,
  };
}
