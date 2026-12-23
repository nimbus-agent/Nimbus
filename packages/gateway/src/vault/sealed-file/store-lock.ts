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

function lockOn(db: Database): StoreLock {
  let held = true;
  return {
    release: () => {
      if (!held) return;
      held = false;
      db.close();
    },
  };
}

export function acquireStoreLock(vaultDir: string): StoreLock {
  ensureFullSqlite();
  const path = join(vaultDir, LOCK_FILE);
  let opened: Database | undefined;
  try {
    const db = new Database(path, { create: true });
    opened = db;
    chmodSync(path, 0o600);
    dbExec(db, "PRAGMA busy_timeout = 0");
    dbExec(db, "BEGIN EXCLUSIVE");
    return lockOn(db);
  } catch (e) {
    opened?.close();
    const code = e instanceof Error && "code" in e ? String(e.code) : "unknown error";
    if (code.startsWith("SQLITE_BUSY")) {
      throw new PlatformInitError(
        "Another Nimbus gateway is using the sealed vault. Stop it first (nimbus stop).",
      );
    }
    throw new PlatformInitError(`The sealed vault cannot be locked (${code}).`);
  }
}
