import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Logger } from "pino";
import type { loadNimbusFilesystemRootsFromConfigDir } from "../../config/filesystem-toml.ts";
import {
  loadNimbusEmbeddingFromConfigDir,
  loadTomlSectionFromConfig,
} from "../../config/nimbus-toml.ts";
import type { loadNimbusSessionFromConfigDir } from "../../config/session-toml.ts";
import { Config } from "../../config.ts";
import { hasUsableAwsCredentials } from "../../connectors/_lib/aws-cli.ts";
import { hasAzureCredentials } from "../../connectors/_lib/azure-token.ts";
import { hasUsableGcpCredentials } from "../../connectors/_lib/gcp-auth.ts";
import { readBitbucketVaultCredential } from "../../connectors/bitbucket-credential.ts";
import { createBlameIndexSyncable } from "../../connectors/blame-index-sync.ts";
import { defaultSyncIntervalMsForService } from "../../connectors/connector-catalog.ts";
import { readConnectorSecret } from "../../connectors/connector-vault.ts";
import { correctDiscordMessageDates } from "../../connectors/discord-message-dates.ts";
import { createFilesystemV2Syncable } from "../../connectors/filesystem-v2-sync.ts";
import { createObsidianSyncable } from "../../connectors/obsidian-sync.ts";
import {
  DEFAULT_OPENAPI_CONFIG,
  type OpenapiConfig,
  parseOpenapiToml,
} from "../../connectors/openapi-indexer-config.ts";
import { createOpenapiIndexerSyncable } from "../../connectors/openapi-indexer-sync.ts";
import { startLatencyFlushScheduler } from "../../db/latency-ring-buffer.ts";
import { applyWritablePragmas, optimizeQueryPlanner } from "../../db/writable-pragmas.ts";
import { createBatteryBackfillGate } from "../../embedding/backfill-gate.ts";
import { createEmbeddingRuntimeNonBlocking } from "../../embedding/create-embedding-runtime.ts";
import {
  embedQueryBestEffort,
  embedQueryDualOutcome,
} from "../../embedding/embedding-readiness.ts";
import type { EmbeddingRuntime as ConcreteEmbeddingRuntime } from "../../embedding/embedding-runtime.ts";
import { dropSymbolsWithoutItemOnce } from "../../graph/item-nodes.ts";
import {
  LocalIndex,
  type LocalIndexOptions,
  type SemanticSearchDeps,
} from "../../index/local-index.ts";
import {
  readIndexedUserVersion,
  refuseNewerIndexFile,
  refuseNewerIndexSchema,
} from "../../index/migrations/schema-refusal.ts";
import { mergeRoots } from "../../index/registered-roots-store.ts";
import { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import { backfillSecurityFindings } from "../../security/findings/finding-backfill.ts";
import { isConnectorConfigured, isJenkinsConfigured } from "../../sync/connector-configured.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { recordDesktopMigration, rollbackBackup } from "../../updater/desktop-migration-record.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { GATEWAY_VERSION } from "../../version.ts";
import type { HostActivity } from "../host-activity.ts";
import { ensureOwnerOnlyFile, tightenToOwnerOnly } from "../owner-only-mode.ts";
import type { PlatformPaths } from "../paths.ts";
import { ensureFullSqlite } from "../sqlite-runtime.ts";
import { applyPendingIndexRestore } from "./index-restore.ts";

function loadOpenapiConfig(configDir: string): OpenapiConfig {
  return loadTomlSectionFromConfig(configDir, "openapi", DEFAULT_OPENAPI_CONFIG, parseOpenapiToml);
}

export type EmbeddingRuntime = ConcreteEmbeddingRuntime | null;

/** `nimbus.db` and its sidecars to owner-only (a no-op on Windows). */
function ownerOnlyIndexFiles(dbPath: string): void {
  ensureOwnerOnlyFile(dbPath);
  tightenToOwnerOnly(`${dbPath}-wal`);
  tightenToOwnerOnly(`${dbPath}-shm`);
}

/**
 * Phase 12: project scanner items indexed before V116 into the findings store. A whole-pass failure never
 * blocks the boot and leaves the marker unset, so the next start resumes it; a row that fails is skipped
 * and the pass still completes and sets the marker.
 * `backfill` is injectable for the wiring test.
 */
export function runSecurityFindingsBackfill(
  db: Database,
  logger?: Pick<Logger, "error">,
  backfill: (db: Database) => unknown = backfillSecurityFindings,
): void {
  try {
    backfill(db);
  } catch (err) {
    logger?.error(
      `security findings backfill failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** What earlier versions stored wrong, and what to log when correcting it fails. */
const CORRECTIONS: readonly (readonly [failed: string, correct: (db: Database) => unknown])[] = [
  ["Discord message dates were not corrected", correctDiscordMessageDates],
  ["functions gone from the code were not dropped from the graph", dropSymbolsWithoutItemOnce],
];

/** A correction that fails waits for the next start. */
function correctOlderRows(db: Database, logger?: Pick<Logger, "error">): void {
  for (const [failed, correct] of CORRECTIONS) {
    try {
      correct(db);
    } catch (err) {
      logger?.error(`${failed}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function openGatewaySqlite(
  where: string | Pick<PlatformPaths, "dataDir" | "runtimeDir">,
  sidecarStops: Array<() => void>,
  logger?: Pick<Logger, "info" | "error">,
): { db: Database; dbPath: string } {
  // One folder for both unless the caller's paths say otherwise.
  const { dataDir, runtimeDir } =
    typeof where === "string" ? { dataDir: where, runtimeDir: where } : where;
  const dbPath = join(dataDir, "nimbus.db");
  // A backup import stages its index for this moment: nothing holds nimbus.db yet.
  const restore = applyPendingIndexRestore(dataDir);
  if (restore.kind === "applied") {
    logger?.info(`index restored from a backup; the previous index is ${restore.previousIndex}`);
  } else if (restore.kind === "kept-current") {
    logger?.error(`index restore postponed to the next start: ${restore.reason}`);
  }
  // Before the first `new Database(...)` in this process: on macOS `Database.setCustomSQLite`
  // only works while no database is open, and without it `loadExtension` — and therefore
  // sqlite-vec — cannot work at all. No-op off darwin. See platform/sqlite-runtime.ts.
  ensureFullSqlite();
  // First, on a read-only handle, before ANY write-capable step (the chmod below, the writable
  // open, its PRAGMAs): a read-write open+close would checkpoint a leftover `-wal` into a newer
  // index, and a chmod touches it. No schema, data or journal-mode change reaches a newer index.
  const probe = refuseNewerIndexFile(dbPath, LocalIndex.SCHEMA_VERSION);
  // Owner-only before the first open, so SQLite creates `-wal`/`-shm` with the same mode; the
  // sidecars of an older install are tightened explicitly. Not yet when the version is unchecked.
  if (probe !== "hot-journal") ownerOnlyIndexFiles(dbPath);
  const db = new Database(dbPath);
  if (probe === "hot-journal") {
    // A hot rollback journal the read-only probe could not roll back: check the version here,
    // FIRST, on the writable handle (its first read is SQLite's crash recovery to the last
    // commit), before the chmod, the journal-mode PRAGMA and the migrations.
    try {
      refuseNewerIndexSchema(db, LocalIndex.SCHEMA_VERSION);
    } catch (err) {
      db.close();
      throw err;
    }
    ownerOnlyIndexFiles(dbPath);
  }
  // Before ensureSchema: migrations write, and this is the handle that converts
  // nimbus.db to WAL for every other connection (journal_mode is a file property).
  applyWritablePragmas(db);
  try {
    LocalIndex.ensureSchema(db, {
      backupDir: join(dataDir, "backups"),
      dbPath,
      neededBackup: () => rollbackBackup(runtimeDir),
      // Phase 9 slice 4c-2: after a desktop update, tell the app which backup undoes this
      // version's schema change. Throws (and so migrates nothing) when it cannot be recorded.
      beforeFirstStep: ({ fromVersion, backupPath }) => {
        recordDesktopMigration({
          runtimeDir,
          dataDir,
          gatewayVersion: GATEWAY_VERSION,
          fromVersion,
          backupPath,
        });
      },
    });
  } catch (err) {
    // A failed boot must not keep the index open (the process exits, and a test removes the dir).
    db.close();
    throw err;
  }
  runSecurityFindingsBackfill(db, logger);
  correctOlderRows(db, logger);
  optimizeQueryPlanner(db);
  const stopLatency = startLatencyFlushScheduler(db);
  sidecarStops.push(() => stopLatency.stop());
  return { db, dbPath };
}

/**
 * #928 — bind-first. This used to `await` the embedding runtime, which on a cold machine
 * awaited a MiniLM fetch from a third-party CDN: the IPC socket stayed unbound for as long
 * as the download took (up to the 600 s worker init window), and `nimbus init` looked hung.
 * `createEmbeddingRuntimeNonBlocking` returns on the same tick and warms up in the background,
 * so assembly reaches `ipc.start()` immediately.
 */
export function createLocalIndexWithEmbeddingRuntime(
  db: Database,
  paths: PlatformPaths,
  vault: NimbusVault,
  syncLogger: Logger,
  configDir: string,
  hostActivity: HostActivity,
  sidecarStops: Array<() => void>,
): {
  localIndex: LocalIndex;
  scheduleItemEmbedding: ((itemId: string) => void) | undefined;
  rt: EmbeddingRuntime;
} {
  const tomlEmbedding = loadNimbusEmbeddingFromConfigDir(configDir);
  // `[embedding] pause_on_battery` has parsed and defaulted to `true` since it was added and
  // nothing has ever read it — a key that lied about what it does. This is its consumer.
  //
  // Built HERE rather than inside the runtime factory because it owns a cancellable poll timer and
  // this is the scope that holds `sidecarStops`: the timer is deliberately not `unref`'d (an
  // unref'd timer never fires when nothing else holds the loop, which would make the pause
  // permanent in a quiet process), so it needs a real teardown.
  const backfill = createBatteryBackfillGate({
    pauseOnBattery: tomlEmbedding.pauseOnBattery,
    hostActivity,
  });
  sidecarStops.push(() => backfill.stop());
  process.stdout.write("[gateway] starting embedding runtime (background)\n");
  const rt = createEmbeddingRuntimeNonBlocking(
    db,
    paths,
    syncLogger,
    tomlEmbedding,
    Config.embeddingsEnabled,
    vault,
    { backfillGate: backfill.gate },
  );
  let scheduleItemEmbedding: ((itemId: string) => void) | undefined;
  let semanticSearch: SemanticSearchDeps | undefined;
  if (rt) {
    scheduleItemEmbedding = rt.scheduleItemEmbedding.bind(rt);
    // DELIBERATE degradation seam. `searchRankedAsync` runs on every ask/agent/brief path, and
    // a warming or timed-out embed throwing there would take `nimbus ask` down with it. It
    // therefore degrades to BM25 — and the degrade is NOT hidden: `embedQueryDualOutcome` keeps
    // the reason, and `searchRankedAsync` hands every caller a `retrieval` block saying the
    // results were keyword-only and why (see `index/search-retrieval.ts`).
    semanticSearch = {
      model: rt.getEmbeddingModel(),
      embedQuery: (text: string) => embedQueryBestEffort(rt, text),
      embedQueryDualOutcome: (text: string) => embedQueryDualOutcome(rt, text),
      activeBackfillPass: () => rt.getActiveBackfillPass(),
    };
  }
  const localIndexOpts: LocalIndexOptions = {};
  if (scheduleItemEmbedding !== undefined) {
    localIndexOpts.scheduleItemEmbedding = scheduleItemEmbedding;
  }
  if (semanticSearch !== undefined) {
    localIndexOpts.semanticSearch = semanticSearch;
  }
  const hasEmbeddingIndexOpts = scheduleItemEmbedding !== undefined || semanticSearch !== undefined;
  const localIndex = hasEmbeddingIndexOpts
    ? new LocalIndex(db, localIndexOpts)
    : new LocalIndex(db);
  return { localIndex, scheduleItemEmbedding, rt };
}

export async function ensureGithubCircleCiSchedulerCompanions(
  localIndex: LocalIndex,
  vault: NimbusVault,
): Promise<void> {
  const pat = await readConnectorSecret(vault, "github", "pat");
  localIndex.ensureGithubActionsSchedulerCompanionIfNeeded({
    githubPatPresent: pat !== null && pat !== "",
    now: Date.now(),
    intervalMs: defaultSyncIntervalMsForService("github_actions"),
  });
  // The billing usage sync (idle until `[cost.github] orgs` is set) and the security alerts are companions of
  // github too, each on its own interval.
  if (pat !== null && pat !== "") {
    for (const id of ["github_billing", "github_security"] as const) {
      const intervalMs = defaultSyncIntervalMsForService(id);
      localIndex.ensureConnectorSchedulerRegistration(id, intervalMs, Date.now());
    }
  }
  // Phase 7 slice 8: the compute-minute cost sync is a companion of gitlab (idle until `[cost.gitlab] groups`).
  const glPat = await readConnectorSecret(vault, "gitlab", "pat");
  if (glPat !== null && glPat.trim() !== "") {
    localIndex.ensureConnectorSchedulerRegistration(
      "gitlab_billing",
      defaultSyncIntervalMsForService("gitlab_billing"),
      Date.now(),
    );
  }
  // Phase 7 slice 9: the Pipelines-minutes cost sync is a companion of bitbucket (idle until `[cost.bitbucket] workspaces`).
  if ((await readBitbucketVaultCredential(vault)).kind !== "none") {
    localIndex.ensureConnectorSchedulerRegistration(
      "bitbucket_billing",
      defaultSyncIntervalMsForService("bitbucket_billing"),
      Date.now(),
    );
  }
  // Phase 7 slice 10: the build-minutes cost sync is a companion of jenkins (idle until `[cost.jenkins]` exists).
  if (await isJenkinsConfigured(vault)) {
    localIndex.ensureConnectorSchedulerRegistration(
      "jenkins_billing",
      defaultSyncIntervalMsForService("jenkins_billing"),
      Date.now(),
    );
  }
  // Phase 7 slice 11a: the AWS cost sync is a companion of aws (idle until `[cost.aws] export`).
  if (await hasUsableAwsCredentials(vault)) {
    localIndex.ensureConnectorSchedulerRegistration(
      "aws_billing",
      defaultSyncIntervalMsForService("aws_billing"),
      Date.now(),
    );
  }
  // Phase 7 slice 12a: the Azure cost sync is a companion of azure (idle until `[cost.azure] export`).
  if (await hasAzureCredentials(vault)) {
    localIndex.ensureConnectorSchedulerRegistration(
      "azure_billing",
      defaultSyncIntervalMsForService("azure_billing"),
      Date.now(),
    );
  }
  // Phase 7 slice 13: the GCP cost sync is a companion of gcp (idle until `[cost.gcp] export_table`).
  if (await hasUsableGcpCredentials(vault)) {
    localIndex.ensureConnectorSchedulerRegistration(
      "gcp_billing",
      defaultSyncIntervalMsForService("gcp_billing"),
      Date.now(),
    );
    // Phase 8 S4a: BigQuery query attribution, idle until `[cost.bigquery] projects`.
    localIndex.ensureConnectorSchedulerRegistration(
      "bigquery_jobs",
      defaultSyncIntervalMsForService("bigquery_jobs"),
      Date.now(),
    );
  }
  // Phase 8 S4c: Databricks usage attribution while the Databricks connector is configured; idle until
  // `[cost.databricks] warehouse_id`.
  if (await isConnectorConfigured(vault, "databricks_usage")) {
    localIndex.ensureConnectorSchedulerRegistration(
      "databricks_usage",
      defaultSyncIntervalMsForService("databricks_usage"),
      Date.now(),
    );
  }
  // Phase 8 S4b: Snowflake usage attribution, while the key pair is stored (removal deletes it, so a removed
  // companion stays removed); idle until `[cost.snowflake] warehouse`.
  if (await isConnectorConfigured(vault, "snowflake_usage")) {
    localIndex.ensureConnectorSchedulerRegistration(
      "snowflake_usage",
      defaultSyncIntervalMsForService("snowflake_usage"),
      Date.now(),
    );
  }
  const cciTok = await readConnectorSecret(vault, "circleci", "api_token");
  localIndex.ensureCircleciSchedulerCompanionIfNeeded({
    circleciTokenPresent: cciTok !== null && cciTok !== "",
    now: Date.now(),
    intervalMs: defaultSyncIntervalMsForService("circleci"),
  });
}

const DEFAULT_EMBEDDING_DIMS = 384;

export function maybeAttachSessionMemoryStore(
  db: Database,
  rt: EmbeddingRuntime,
  sessionToml: ReturnType<typeof loadNimbusSessionFromConfigDir>,
  sidecarStops: Array<() => void>,
): SessionMemoryStore | undefined {
  if (readIndexedUserVersion(db) < 10) {
    return undefined;
  }
  const sessionMemoryStore =
    rt == null
      ? new SessionMemoryStore({
          db,
          dims: DEFAULT_EMBEDDING_DIMS,
          embedText: () => Promise.resolve(null),
        })
      : new SessionMemoryStore({
          db,
          dims: rt.getEmbeddingDims(),
          // Best-effort by design: session-memory recall ADDS optional context and never
          // reports "no results" to a human, so a warming model degrades it rather than
          // failing the turn. Explicit, not accidental (#928).
          embedText: (t) => embedQueryBestEffort(rt, t),
        });
  const ttlMs = Math.max(1, sessionToml.memoryTtlHours) * 3_600_000;
  const timer = setInterval(() => {
    try {
      sessionMemoryStore.pruneExpired(ttlMs, Date.now());
    } catch {
      /* ignore */
    }
  }, 3_600_000);
  sidecarStops.push(() => clearInterval(timer));
  return sessionMemoryStore;
}

// Register the filesystem-root-backed syncables (filesystem-v2 / openapi-indexer / obsidian) on the
// real scheduler. These are NOT policy connectors, so they register directly (no allowlist filter).
export function registerFilesystemRootSyncables(
  syncScheduler: SyncScheduler,
  localIndex: LocalIndex,
  configDir: string,
  tomlRoots: ReturnType<typeof loadNimbusFilesystemRootsFromConfigDir>,
  registeredRoots: ReturnType<typeof loadNimbusFilesystemRootsFromConfigDir>,
): void {
  // filesystem-v2 (git commits + optional symbols/deps per the root's own flags) and the blame
  // indexer act on the full set — a CLI-registered blame root needs git_commit items so its blame
  // SHAs resolve (the why-lens join). TOML wins on collision; a missing folder is dropped.
  const allRoots = mergeRoots(tomlRoots, registeredRoots);
  if (allRoots.length > 0) {
    localIndex.ensureConnectorSchedulerRegistration("filesystem", 10 * 60 * 1000, Date.now());
    syncScheduler.register(createFilesystemV2Syncable({ roots: allRoots }));
    localIndex.ensureConnectorSchedulerRegistration("blame", 10 * 60 * 1000, Date.now());
    syncScheduler.register(createBlameIndexSyncable({ roots: allRoots }));
  }
  // OpenAPI spec indexing and Obsidian vault semantics are opt-in via [[filesystem.roots]] only:
  // `nimbus index add <repo>` registers a blame/index root, NOT an API-spec source or a note vault.
  if (tomlRoots.length > 0) {
    localIndex.ensureConnectorSchedulerRegistration("openapi", 10 * 60 * 1000, Date.now());
    syncScheduler.register(
      createOpenapiIndexerSyncable({
        roots: tomlRoots,
        config: loadOpenapiConfig(configDir),
      }),
    );
    localIndex.ensureConnectorSchedulerRegistration("obsidian", 10 * 60 * 1000, Date.now());
    syncScheduler.register(createObsidianSyncable({ roots: tomlRoots }));
  }
}
