import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { encryptIndexFile } from "./index-stream-crypto.ts";
import { dbRun } from "./write.ts";

/**
 * Writes the live index, encrypted, to `outPath` for a backup. `VACUUM INTO` takes a consistent
 * copy while the gateway runs (the same statement pre-migration backups use, through `dbRun`,
 * I14). The plaintext copy is made in an owner-only folder inside `dataDir` (never the shared
 * temp folder, since the index holds mail, documents and messages) and removed before this
 * returns, whether or not the encryption succeeded.
 *
 * Bounds: `VACUUM INTO` is synchronous on the gateway's connection, so a large index pauses other
 * requests while it is copied; the folder needs about twice the index's size free.
 */
export async function writeEncryptedIndexSnapshot(input: {
  db: Database;
  dataDir: string;
  outPath: string;
  dek: Uint8Array;
  schemaVersion: number;
}): Promise<{ itemCount: number }> {
  const scratch = join(input.dataDir, `backup-stage-${randomBytes(6).toString("hex")}`);
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  try {
    const itemCount = (input.db.query("SELECT COUNT(*) AS c FROM item").get() as { c: number }).c;
    const plain = join(scratch, "index.db");
    dbRun(input.db, "VACUUM INTO ?", [plain]);
    await encryptIndexFile(plain, input.outPath, input.dek, input.schemaVersion);
    return { itemCount };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
