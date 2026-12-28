import type { Database } from "bun:sqlite";
import { readJournalMode } from "../../db/writable-pragmas.ts";
import { dbExec, dbRun, dbTransaction } from "../../db/write.ts";
import {
  type MigrationBackupOptions,
  oneBackupPerRun,
  pruneOldBackups,
} from "./migration-backup.ts";
import {
  MigrationRollbackError,
  readIndexedUserVersion,
  refuseNewerIndexSchema,
} from "./schema-refusal.ts";
import { type IndexedSchemaStep, recordMigration } from "./step-helpers.ts";
import { INDEXED_SCHEMA_STEPS } from "./step-table.ts";

export { rebuildCaptureForV97 } from "./hand-written-steps.ts";

const MIGRATIONS_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS _schema_migrations (
  version INTEGER PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
`;

export { RESOLVE_KEY_BACKFILL_CHUNK } from "./resolve-key-backfill.ts";
export type { MigrationBackupOptions };

/**
 * The highest `toVersion` across every registered step — i.e. the schema version a fresh
 * database ends up at after every step runs. `local-index.ts`'s `CURRENT_SCHEMA_VERSION` must
 * equal this: every production caller (`LocalIndex.ensureSchema`) passes
 * `CURRENT_SCHEMA_VERSION` as the migration TARGET, and `runIndexedSchemaMigrations` stops once
 * the database's `user_version` reaches that target — so a step registered above the constant is
 * inert in production even though it runs fine in a test that passes an explicit target. Derived
 * here (not hand-written) so the two can never silently drift apart again; see
 * `runner.backfills.test.ts`'s drift-guard test. Does not expose `apply`, so a caller cannot use this to
 * run steps out of band — it is read-only version bookkeeping.
 */
export function maxRegisteredIndexedSchemaVersion(): number {
  return INDEXED_SCHEMA_STEPS.reduce((max, step) => Math.max(max, step.toVersion), 0);
}

const BACKFILL_LABELS: readonly string[] = [
  "initial filesystem schema (backfilled)",
  "scheduler_state + sync_telemetry (backfilled)",
  "unified item + item_fts + person (backfilled)",
  "person.linked (backfilled)",
  "person extra handles (backfilled)",
  "embedding_chunk + vec_items_384 (backfilled)",
  "graph_entity + graph_relation (backfilled)",
  "watcher + watcher_event (backfilled)",
  "workflow + workflow_run + workflow_run_step (backfilled)",
  "extension + session_memory (backfilled)",
  "user_mcp_connector (backfilled)",
  "graph_relation_type filesystem edges (backfilled)",
  "connector health state + history (backfilled)",
  "query_latency_log + slow_query_log (backfilled)",
  "connector_remove_intent (backfilled)",
  "llm_models table + sync_state.context_window_tokens (backfilled)",
  "sub_task_results (backfilled)",
  "audit_log BLAKE3 chain + _meta (backfilled)",
  "lan_peers (LAN remote-access peer registry) (backfilled)",
  "llm_task_defaults (per-task-type LLM model defaults) (backfilled)",
  "sync_state.depth (per-connector reindex depth) (backfilled)",
  "watcher.graph_predicate_json (graph-aware conditions) (backfilled)",
  "workflow_run.dry_run + workflow_run.params_override_json (WS5-D Polish) (backfilled)",
  "audit_log.session_id (transcript rehydration support) (backfilled)",
  "api_endpoint shadow table (Wave A PR 1) (backfilled)",
  "obsidian_notes shadow table (Wave A PR 2) (backfilled)",
  "merged_as graph_relation_type (DORA Lead Time, T4 PR 2) (backfilled)",
  "deployment_items shadow table (T4 PR 3b) (backfilled)",
  "tool_call_log audit table (T6 PR 2) (backfilled)",
  "vec_items_1536 + dim-aware delete triggers (T6 PR 3) (backfilled)",
  "extension_dependency table + reverse-dep index (T2 PR 4) (backfilled)",
  "git_blame_line table (security scan v2 blame attribution) (backfilled)",
  "federation namespaces/filters/grants + audit_log.federation_json (federation v33) (backfilled)",
  "identity_session/scim_user/identity_binding/oidc_jwks_cache (identity v34) (backfilled)",
  "team_vault_entries/grants + hitl_delegations (team vault + multi-user/quorum HITL v35) (backfilled)",
  "org_policy_state + policy_anchor_pin (policy v36) (backfilled)",
  "gdpr_purge_job + gdpr_purge_request (gdpr purge ledger v37) (backfilled)",
  // NOTE: BACKFILL_LABELS intentionally stops at v37. The ledger has existed since v18, so any DB
  // at v38+ already has populated `_schema_migrations` rows and backfill short-circuits before the
  // loop — newer migrations need no backfill label. (runner.backup-and-rollback.test.ts pins the
  // missing-label throw to v38.) Do NOT append a label per new migration or that error branch
  // becomes unreachable.
];

function backfillMigrationsLedger(db: Database): void {
  const uv = readIndexedUserVersion(db);
  if (uv < 1) {
    return;
  }
  const row = db.query(`SELECT COUNT(*) as c FROM _schema_migrations`).get() as
    | { c: number }
    | undefined;
  const c = row?.c ?? 0;
  if (c > 0) {
    return;
  }
  const now = Date.now();
  dbTransaction(db, () => {
    for (let v = 1; v <= uv; v++) {
      const label = BACKFILL_LABELS[v - 1];
      if (label === undefined) {
        throw new Error(
          `Backfill migration label missing for schema v${String(v)} (extend BACKFILL_LABELS in runner.ts)`,
        );
      }
      recordMigration(db, v, label, now);
    }
  });
}

/**
 * Whether `db` is a brand-new index: the only kind `withRelaxedSyncForFreshBuild` may build
 * without a flush per commit. Both halves are required.
 *
 * - `user_version` is 0, the same test `oneBackupPerRun` uses to skip a fresh install's backup.
 *   Anything past 0 is an UPGRADE of an index that may hold user data, and is never relaxed.
 * - The schema holds nothing but the `_schema_migrations` ledger, which
 *   `runIndexedSchemaMigrations` creates before it asks. A version-0 file can still hold data (a
 *   table some other writer made), and such a file keeps full durability. SQLite's reserved
 *   `sqlite_*` objects (`sqlite_stat1`, autoindexes) are bookkeeping and do not count; the `\_`
 *   escape stops `_` matching any character. TEMP objects are not in `sqlite_master` at all.
 */
export function isFreshIndexDatabase(db: Database): boolean {
  if (readIndexedUserVersion(db) !== 0) return false;
  const other = db
    .query(
      String.raw`SELECT 1 FROM sqlite_master
       WHERE NOT (type = 'table' AND name = '_schema_migrations')
         AND name NOT LIKE 'sqlite\_%' ESCAPE '\'
       LIMIT 1`,
    )
    .get();
  return other === null;
}

/**
 * Runs `fn` (a migration chain) with `PRAGMA synchronous = OFF` when `fresh`, then puts back the
 * level the connection arrived with, in a `finally`, so a failed step restores it too and its
 * `MigrationRollbackError` propagates unchanged. After a successful build a WAL database is also
 * checkpointed (`TRUNCATE`) with that level back in force. When not `fresh`, `fn` just runs.
 *
 * WHY. A fresh database runs every step from version 0, each in its own transaction, so under
 * SQLite's default `synchronous = FULL` it pays one forced disk flush per step: ~70 of them, for a
 * database that holds nothing. Measured on a dev machine (medians of 5), a fresh on-disk build
 * drops from ~190 to ~67 ms on a rollback journal and from ~75 to ~42 ms in WAL mode, the closing
 * checkpoint included. The Windows CI runners take several seconds per database, 18–30 s under
 * contention, and every gateway boot (so every e2e test) and every test that migrates a fresh
 * on-disk index pays it. A real user pays it once.
 *
 * WHY IT IS SAFE. `fresh` comes from `isFreshIndexDatabase`, so the window covers only a database
 * with no user data. With `synchronous = OFF` an application crash cannot corrupt the file (every
 * write has already been handed to the OS); only an OS crash or power loss inside the window can,
 * and at worst it corrupts that EMPTY database. Durability is re-established before return: the
 * WAL checkpoint, at a syncing level, syncs the log and then the database file; a rollback-journal
 * database needs nothing extra, because its next commit at a syncing level fsyncs the whole file,
 * these pages included. A failed build is not checkpointed, so nothing can replace its error; its
 * partial schema is just as data-free. The restore writes back the exact number SQLite reported
 * (every value it reports round-trips through the setter), never a hard-coded FULL: a caller that
 * chose NORMAL gets NORMAL back.
 *
 * NOT RELAXED inside the caller's own open transaction. SQLite refuses to change the level there
 * ("Safety level may not be changed inside a transaction"), and the chain then rides that
 * transaction's single commit anyway, so there is no per-step flush to save. A migration inside a
 * caller's `BEGIN` worked before this helper existed and must keep working.
 */
export function withRelaxedSyncForFreshBuild<T>(db: Database, fresh: boolean, fn: () => T): T {
  const previous = fresh && !db.inTransaction ? readSynchronousLevel(db) : null;
  if (previous === null) return fn();
  dbRun(db, "PRAGMA synchronous = OFF");
  let result: T;
  try {
    result = fn();
  } finally {
    dbRun(db, `PRAGMA synchronous = ${String(previous)}`);
  }
  if (readJournalMode(db) === "wal") dbRun(db, "PRAGMA wal_checkpoint(TRUNCATE)");
  return result;
}

/** The connection's `PRAGMA synchronous` level, or null when SQLite reports something else. */
function readSynchronousLevel(db: Database): number | null {
  const row = db.query("PRAGMA synchronous").get() as { synchronous?: unknown } | null;
  const level = row?.synchronous;
  return typeof level === "number" && Number.isInteger(level) && level >= 0 ? level : null;
}

function applyIndexedSchemaStep(
  db: Database,
  step: IndexedSchemaStep,
  currentVersion: number,
  targetVersion: number,
  backupBeforeRun: (firstToVersion: number) => string | null,
  now: number,
): number | null {
  if (currentVersion !== step.fromVersion || targetVersion < step.toVersion) {
    return null;
  }
  const backupPath = backupBeforeRun(step.toVersion);

  try {
    step.apply(db, now);
  } catch (err) {
    throw new MigrationRollbackError(step.toVersion, backupPath, err);
  }

  return step.toVersion;
}

export function runIndexedSchemaMigrations(
  db: Database,
  targetVersion: number,
  backupOptions?: MigrationBackupOptions,
): void {
  refuseNewerIndexSchema(db, targetVersion);
  dbExec(db, MIGRATIONS_LEDGER_SQL);
  backfillMigrationsLedger(db);

  let ver = readIndexedUserVersion(db);
  if (ver >= targetVersion) {
    return;
  }

  const now = Date.now();
  let anyStepRan = false;
  const backupBeforeRun = oneBackupPerRun(db, ver, backupOptions);

  withRelaxedSyncForFreshBuild(db, isFreshIndexDatabase(db), () => {
    for (const step of INDEXED_SCHEMA_STEPS) {
      const nextVer = applyIndexedSchemaStep(db, step, ver, targetVersion, backupBeforeRun, now);
      if (nextVer !== null) {
        ver = nextVer;
        anyStepRan = true;
      }
    }
  });

  if (ver !== targetVersion) {
    throw new Error(
      `Unsupported local index schema version: ${String(ver)} (expected 0–${String(targetVersion)})`,
    );
  }

  if (anyStepRan && backupOptions !== undefined) {
    try {
      pruneOldBackups(backupOptions.backupDir, backupOptions.neededBackup?.() ?? null);
    } catch {
      /* pruning failure must not prevent successful startup */
    }
  }
}
