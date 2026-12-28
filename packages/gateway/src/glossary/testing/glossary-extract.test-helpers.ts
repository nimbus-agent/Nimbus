import { Database } from "bun:sqlite";
import { beforeEach } from "bun:test";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { BUILTIN_SOURCE_MAPPING } from "../../sources/source-mapping.ts";

/** There is no `runMigrations` export — this wrapper matches every other test in the repo. */
export function runMigrations(db: Database): void {
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
}

export const OPTS = {
  maxNewTermsPerPass: 25,
  statsRecheckPerPass: 50,
  statsRecheckCooldownMs: 0,
  minDocFreq: 3,
  consolidateTimeoutMs: 1000,
  retryBaseCooldownMs: 1000,
  nowMs: 5000,
  mapping: BUILTIN_SOURCE_MAPPING,
};

/**
 * Disables the phase-A reconcile sweep for the snippet-upgrade tests below.
 *
 * Those tests seed `glossary_term` rows directly via raw SQL rather than
 * through `markConsolidated`/`upsertCandidate`, so `stats_verified_at` is left
 * at its schema default of 0. With `OPTS.statsRecheckCooldownMs` at 0,
 * `reconcilePass` (which runs unconditionally at the top of every
 * `runGlossaryPass` call) would treat every one of those rows as stale,
 * recompute its FTS doc frequency against the throwaway backing item text
 * (which never mentions the synthetic term keys), find 0 < `minDocFreq`, and
 * demote the row back to `pending` with its definition cleared — before
 * `consolidatePhase` (the thing under test) ever runs. `statsRecheckPerPass: 0`
 * makes that sweep select zero rows, so the tests exercise only the
 * allocation logic they name.
 */
export const PASS_OPTS = { ...OPTS, statsRecheckPerPass: 0 };

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupGlossaryExtractTests() {
  let db: Database;

  function seedTermItems(count: number, text: string, startId = 0): void {
    for (let i = 0; i < count; i++) {
      upsertIndexedItem(db, {
        service: "slack",
        type: "message",
        externalId: `m${String(startId + i)}`,
        title: text,
        bodyPreview: text,
        modifiedAt: 1000 + startId + i,
        syncedAt: 1000 + startId + i,
      });
    }
  }

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
  });

  return {
    get db() {
      return db;
    },
    seedTermItems,
  };
}
