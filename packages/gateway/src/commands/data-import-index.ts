import { Database } from "bun:sqlite";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decryptIndexFile, readIndexPayloadSchema } from "../db/index-stream-crypto.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";

/** The restored index waits under this name until the gateway's next start swaps it in. */
export const PENDING_RESTORE_NAME = "nimbus.db.restore";

/**
 * Decrypts a backup's index payload into `dataDir` and checks it before anything is changed:
 * the header's schema version, SQLite's `quick_check` and the file's own `user_version` must
 * agree with `schemaVersion` (the manifest's, which the import already matched to this build).
 * Returns the staged file; the caller commits it ({@link commitIndexRestore}) only after the
 * vault entries are restored, and discards it on any failure.
 */
export async function stageIndexRestore(input: {
  payloadPath: string;
  dataDir: string;
  dek: Uint8Array;
  schemaVersion: number;
}): Promise<string> {
  const header = readIndexPayloadSchema(input.payloadPath);
  if (header !== input.schemaVersion) {
    throw new Error(
      `backup index payload is schema V${String(header)}, but the backup says V${String(input.schemaVersion)}`,
    );
  }
  const partial = join(input.dataDir, `${PENDING_RESTORE_NAME}.partial`);
  rmSync(partial, { force: true });
  await decryptIndexFile(input.payloadPath, partial, input.dek);
  try {
    ensureFullSqlite(); // D30; a no-op once the gateway has opened its index
    const db = new Database(partial, { readonly: true });
    try {
      const check = db.query("PRAGMA quick_check").get() as { quick_check: string } | undefined;
      if (check?.quick_check !== "ok") {
        throw new Error(`backup index failed SQLite's check: ${String(check?.quick_check)}`);
      }
      const version = readIndexedUserVersion(db);
      if (version !== input.schemaVersion) {
        throw new Error(
          `backup index is schema V${String(version)}, but the backup says V${String(input.schemaVersion)}`,
        );
      }
    } finally {
      db.close();
    }
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  return partial;
}

/** Marks the staged index for the next gateway start (`platform/assemble/index-restore.ts`). */
export function commitIndexRestore(partial: string, dataDir: string): void {
  renameSync(partial, join(dataDir, PENDING_RESTORE_NAME));
}

export function discardIndexRestore(partial: string | null): void {
  if (partial !== null) rmSync(partial, { force: true });
}
