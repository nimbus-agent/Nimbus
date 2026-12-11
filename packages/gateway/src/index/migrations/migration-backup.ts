import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { vacuumAndGzip } from "../../db/vacuum-gzip.ts";

/**
 * The pre-migration backup of `runIndexedSchemaMigrations` (`runner.ts`): written once per run,
 * pruned after 30 days. Moved out of `runner.ts`, which is past the 500-line cap (Phase 9 4c-2).
 */

export type MigrationBackupOptions = {
  backupDir: string;
  dbPath: string;
  /**
   * Phase 9 slice 4c-2: called once per run, after the backup is written (`backupPath` null for a
   * version-0 database, which gets none) and BEFORE the first step. A throw propagates, so no step
   * runs: the desktop app's rollback reads "no record" as "this version changed no schema".
   */
  beforeFirstStep?: (info: { fromVersion: number; backupPath: string | null }) => void;
};

/**
 * The pre-migration backup policy for ONE `runIndexedSchemaMigrations` call: at most one backup,
 * written lazily before the first step that actually runs, and its path reused for every later
 * step's rollback message (it predates all of them).
 *
 * It used to be one backup PER STEP. Each is a full `VACUUM INTO` plus a gzip, so an upgrade
 * across N versions copied the whole index N times, and a FRESH install — every step from 0 —
 * wrote ~70 backups of an empty database into `backups/` on first boot. That first-boot cost is
 * fsync-bound, which is why it is invisible on a dev machine (~0.5 s) and took the Windows CI
 * runner's PAL boot test past its 30 s budget.
 *
 * A database starting at version 0 gets no backup: it has no schema, so it holds nothing a
 * backup could restore. `beforeFirstStep` still runs for it, with a null path.
 */
export function oneBackupPerRun(
  db: Database,
  startVersion: number,
  backupOptions: MigrationBackupOptions | undefined,
): (firstToVersion: number) => string | null {
  if (backupOptions === undefined) return () => null;
  let done = false;
  let path: string | null = null;
  return (firstToVersion) => {
    if (!done) {
      path = startVersion === 0 ? null : writePreMigrationBackup(db, firstToVersion, backupOptions);
      // Before `done`: a throw here leaves the run unstarted, and it propagates out of the run.
      backupOptions.beforeFirstStep?.({ fromVersion: startVersion, backupPath: path });
      done = true;
    }
    return path;
  };
}

function writePreMigrationBackup(
  db: Database,
  version: number,
  opts: MigrationBackupOptions,
): string {
  mkdirSync(opts.backupDir, { recursive: true, mode: 0o700 });

  const timestamp = Date.now();
  const uniq = randomUUID();
  const tmpPath = join(
    opts.backupDir,
    `pre-migration-${String(version)}-${String(timestamp)}-${uniq}.db`,
  );
  const gzPath = `${tmpPath}.gz`;

  vacuumAndGzip(db, tmpPath, gzPath);

  return gzPath;
}

// Exported for direct branch testing of the missing-directory catch path (the normal
// migration flow always mkdir's the backup dir before pruning, so it can't reach it).
export function pruneOldBackups(backupDir: string, maxAgeDays: number): void {
  let entries: string[];
  try {
    entries = readdirSync(backupDir);
  } catch {
    return;
  }
  const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  for (const name of entries) {
    if (!name.endsWith(".db.gz")) {
      continue;
    }
    const fullPath = join(backupDir, name);
    try {
      const st = statSync(fullPath);
      if (st.mtimeMs < cutoffMs) {
        rmSync(fullPath);
      }
    } catch {
      /* ignore stat/rm failures — best-effort pruning */
    }
  }
}
