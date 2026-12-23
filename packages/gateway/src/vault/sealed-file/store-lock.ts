import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";

import { dbExec } from "../../db/write.ts";
import { PlatformInitError } from "../../platform/errors.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";

const LOCK_FILE = "sealed.lock.db";

/**
 * Held for as long as the process may write the sealed vault, so two gateways never overwrite each
 * other. It is an open exclusive SQLite transaction: the kernel lock under it ends with the process
 * however it dies, and, unlike `flock`, a child process does not inherit it and keep it.
 */
export interface StoreLock {
  release(): void;
}

export function acquireStoreLock(vaultDir: string): StoreLock {
  ensureFullSqlite();
  const path = join(vaultDir, LOCK_FILE);
  const db = new Database(path, { create: true });
  try {
    chmodSync(path, 0o600);
    dbExec(db, "PRAGMA busy_timeout = 0");
    dbExec(db, "BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    const code = e !== null && typeof e === "object" && "code" in e ? String(e.code) : "";
    if (code.startsWith("SQLITE_BUSY")) {
      throw new PlatformInitError(
        "Another Nimbus gateway is using the sealed vault. Stop it first (nimbus stop).",
      );
    }
    throw new PlatformInitError(`The sealed vault cannot be locked (${code || "unknown error"}).`);
  }
  let held = true;
  return {
    release: () => {
      if (!held) return;
      held = false;
      db.close();
    },
  };
}
