import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { openMigratedDb } from "../../index/migrated-db-template.ts";
import { recordPrChangedFiles } from "../../prfiles/pr-changed-file-store.ts";
import type { DiagnosticsRpcContext } from "../diagnostics-rpc.ts";

export function makeCtx(dataDir: string): DiagnosticsRpcContext {
  return {
    dataDir,
    configDir: dataDir,
    consent: { pendingCount: () => 0 } as never,
    gatewayVersion: "0.0.0-test",
    startedAtMs: Date.now(),
  };
}

export function makeCtxWithIndex(dataDir: string): {
  ctx: DiagnosticsRpcContext;
  db: Database;
  localIndex: LocalIndex;
} {
  // Copies a migrated template rather than replaying 55 migrations per test — this helper is
  // called by 68 tests in this file, which made it the single slowest file in the Windows suite.
  const db = openMigratedDb(join(dataDir, "nimbus.db"));
  const localIndex = new LocalIndex(db);
  const ctx: DiagnosticsRpcContext = {
    dataDir,
    configDir: dataDir,
    consent: { pendingCount: () => 0 } as never,
    gatewayVersion: "0.0.0-test",
    startedAtMs: Date.now() - 5000,
    localIndex,
  };
  return { ctx, db, localIndex };
}

export function rmTmp(dir: string): void {
  try {
    // maxRetries: 0 / retryDelay: 0 — a pinned handle (e.g. from makeCtxWithIndex's
    // Database) must fail FAST rather than block the hook's timeout budget; a leaked
    // temp dir is the accepted trade-off (#972, #973). Do NOT turn this back into a
    // blocking retry.
    rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
  } catch {
    /* best-effort */
  }
}

// -- negation-query seed helpers (index.queryItems: notTouching / noDownstreamIncident) --------
//
// Production writers, not hand-rolled INSERTs — `recordPrChangedFiles` for PR coverage,
// `upsertGraphEntity`/`upsertGraphRelation` for the graph_entity bridge — mirroring the
// "diag.snapshot carries prFileCoverage" test above and `premortem/cohort.test-helpers.ts`.

export function seedCoveredPr(db: Database, id: string, paths: readonly string[]): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES (?, 'github', 'pr', ?, ?, 0, 0)`,
    [id, id, id],
  );
  recordPrChangedFiles(db, {
    itemId: id,
    repoFull: "o/r",
    files: paths.map((path) => ({ path, status: "modified", counterpartPath: null })),
    apiFileCount: paths.length,
    truncated: false,
    nowMs: 1,
  });
}
