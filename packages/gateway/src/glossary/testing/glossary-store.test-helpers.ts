import { Database } from "bun:sqlite";
import { beforeEach } from "bun:test";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { sourceTypesFor } from "../../sources/source-kinds.ts";
import { markConsolidated, upsertCandidate } from "../glossary-store.ts";
import type { GlossarySets } from "../glossary-types.ts";

/** There is no `runMigrations` export — this wrapper matches every other test in the repo. */
export function runMigrations(db: Database): void {
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
}

export const QUEUE = { nowMs: 10_000, retryBaseCooldownMs: 1000, minDocFreq: 0 };

/** The built-in mapping: every known type is effective, so the queues take the fast path. */
export const BUILTIN_SETS: GlossarySets = {
  effective: sourceTypesFor("glossary"),
  known: sourceTypesFor("glossary"),
  fast: true,
};

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupGlossaryStoreTests() {
  let db: Database;

  function seedItem(o: {
    externalId: string;
    service?: string;
    type?: string;
    title: string;
    body: string;
    modifiedAt: number;
  }): void {
    upsertIndexedItem(db, {
      service: o.service ?? "slack",
      type: o.type ?? "message",
      externalId: o.externalId,
      title: o.title,
      bodyPreview: o.body,
      modifiedAt: o.modifiedAt,
      syncedAt: o.modifiedAt,
    });
  }

  function seedCandidate(key: string, score = 1): void {
    upsertCandidate(db, {
      key,
      surface: key.toUpperCase(),
      form: "acronym",
      stats: {
        docFreq: 3,
        serviceSpread: 1,
        firstSeenAt: 100,
        lastSeenAt: 200,
        topSources: [],
        contributingTypes: [],
      },
      score,
      nowMs: 1000,
    });
  }

  function consolidate(key: string, nowMs = 2000, synonyms: string[] = []): void {
    markConsolidated(db, {
      termKey: key,
      definition: "d",
      definitionSource: "llm",
      definitionLocal: false,
      synonyms,
      nearMisses: [],
      nowMs,
    });
  }

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
  });

  return {
    get db() {
      return db;
    },
    seedItem,
    seedCandidate,
    consolidate,
  };
}
