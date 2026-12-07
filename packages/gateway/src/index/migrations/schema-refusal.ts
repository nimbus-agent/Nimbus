import type { Database } from "bun:sqlite";

/**
 * Phase 9 slice 3a: an older gateway must never open, migrate or write an index whose schema is
 * newer than its code. `nimbus start` copies this code as a literal (the CLI cannot import the
 * gateway), so the value is load-bearing.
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

/** Throws `IndexSchemaNewerError` when the index's `user_version` exceeds `supportedVersion`. Read-only. */
export function refuseNewerIndexSchema(db: Database, supportedVersion: number): void {
  const row = db.query("PRAGMA user_version").get() as { user_version: number } | undefined;
  const v = row?.user_version;
  const found = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : 0;
  if (found > supportedVersion) {
    throw new IndexSchemaNewerError(found, supportedVersion);
  }
}
