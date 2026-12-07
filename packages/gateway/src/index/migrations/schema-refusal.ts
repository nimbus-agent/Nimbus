import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";

/**
 * Phase 9 slice 3a: an older gateway must never open, migrate or write an index whose schema is
 * newer than its code. `nimbus start` copies this code as a literal (the CLI cannot import the
 * gateway), so the value is load-bearing.
 *
 * The CLI's scan (`packages/cli/src/lib/gateway-log-tail.ts` `findRefusalMessage`) depends on three
 * things in the message below: the code followed by ": ", the closing sentence "The index was not
 * changed.", and the message being ONE line. Change that wording only together with that regex; the
 * `start-newer-index` e2e test is the only cross-package check.
 *
 * `MigrationRollbackError` also lives here, as the runner's other error type.
 */
export const INDEX_SCHEMA_NEWER_CODE = "ERR_INDEX_SCHEMA_NEWER";

export class IndexSchemaNewerError extends Error {
  readonly code = INDEX_SCHEMA_NEWER_CODE;
  readonly foundVersion: number;
  readonly supportedVersion: number;

  constructor(found: number, supported: number) {
    super(
      `${INDEX_SCHEMA_NEWER_CODE}: the Nimbus index uses schema V${String(found)}, but this Nimbus supports up to V${String(supported)}. It was written by a newer Nimbus; install that version or newer. The index was not changed.`,
    );
    this.name = "IndexSchemaNewerError";
    this.foundVersion = found;
    this.supportedVersion = supported;
  }
}

export class MigrationRollbackError extends Error {
  readonly migrationVersion: number;
  readonly backupPath: string | null;
  override readonly cause: unknown;

  constructor(version: number, backupPath: string | null, cause: unknown) {
    const hint =
      backupPath === null
        ? " No backup was available (in-memory or missing DB path)."
        : ` A pre-migration backup was saved to: ${backupPath}`;
    super(`Migration v${String(version)} failed and was rolled back.${hint}`);
    this.name = "MigrationRollbackError";
    this.migrationVersion = version;
    this.backupPath = backupPath;
    this.cause = cause;
  }
}

/** The index's `user_version`, normalised to a non-negative-safe integer (0 when unreadable). */
export function readIndexedUserVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as { user_version: number } | undefined;
  const v = row?.user_version;
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : 0;
}

/**
 * Throws `IndexSchemaNewerError` when the index's `user_version` exceeds `supportedVersion`. Reads
 * one PRAGMA; makes no schema, data or journal-mode change.
 */
export function refuseNewerIndexSchema(db: Database, supportedVersion: number): void {
  const found = readIndexedUserVersion(db);
  if (found > supportedVersion) {
    throw new IndexSchemaNewerError(found, supportedVersion);
  }
}

/**
 * Probes an existing index file on a READ-ONLY handle and refuses a newer one, before any caller
 * opens it read-write. A read-write open followed by a close would checkpoint a leftover `-wal`
 * into `nimbus.db` (and the caller's owner-only chmod would touch it); a read-only handle does
 * neither. A missing file is a fresh install: nothing to probe.
 */
export function refuseNewerIndexFile(dbPath: string, supportedVersion: number): void {
  if (!existsSync(dbPath)) return;
  ensureFullSqlite();
  const probe = new Database(dbPath, { readonly: true });
  try {
    refuseNewerIndexSchema(probe, supportedVersion);
  } finally {
    probe.close();
  }
}
