import { Database } from "bun:sqlite";
import { beforeEach } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { BUILTIN_SOURCE_MAPPING } from "../../sources/source-mapping.ts";
import type { DecisionLlm } from "../decision-llm-adapter.ts";

export function runMigrations(db: Database): void {
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
}

export const OPTS = {
  nowMs: 10_000,
  useLlm: true,
  maxLlmCalls: 25,
  retryCooldownMs: 1_000,
  mapping: BUILTIN_SOURCE_MAPPING,
};

export function scriptedLlm(replies: Record<string, string>, fallback: string): DecisionLlm {
  return {
    complete: async (prompt: string) => {
      for (const [needle, reply] of Object.entries(replies)) {
        if (prompt.includes(needle)) return reply;
      }
      return fallback;
    },
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupDecisionExtractTests() {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
  });

  function seed(
    id: string,
    service: string,
    type: string,
    title: string,
    body: string,
    at: number,
  ): void {
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body, body_preview, modified_at, synced_at, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [id, service, type, id, title, body, body, at, at],
    );
  }

  return {
    get db() {
      return db;
    },
    seed,
  };
}
