import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The index and every file SQLite keeps beside it: a hot `-journal` or a `-wal` belongs to it. */
const SIDECARS = ["", "-wal", "-shm", "-journal"] as const;

const SQLITE_HEADER = "SQLite format 3\0";

type Rename = (from: string, to: string) => void;

/** Puts back what was moved aside. Throws, naming each file, when one cannot be. */
function putBack(moved: readonly string[], aside: string, dbPath: string, rename: Rename): void {
  const stranded: string[] = [];
  for (const suffix of moved) {
    try {
      rename(aside + suffix, dbPath + suffix);
    } catch {
      stranded.push(`${aside}${suffix} -> ${dbPath}${suffix}`);
    }
  }
  if (stranded.length > 0) {
    throw new Error(
      `The restore failed and the current database could not be put back. Move these files back before starting Nimbus: ${stranded.join(", ")}`,
    );
  }
}

/**
 * Replaces `dbPath` with the snapshot's database. The current file and its `-wal`, `-shm` and
 * `-journal` move to `backups/nimbus-pre-restore-<time>.db*` first: SQLite would replay a WAL left by
 * a gateway that stopped hard into the restored file. The gateway's own restore does the same
 * (`platform/assemble/index-restore.ts`). A failure puts the current files back.
 *
 * Returns where the previous database is kept, or undefined when there was none.
 */
export function restoreDbFromSnapshot(
  snapshotPath: string,
  dbPath: string,
  now: Date = new Date(),
  rename: Rename = renameSync,
): string | undefined {
  const raw = Bun.gunzipSync(readFileSync(snapshotPath));
  if (Buffer.from(raw.subarray(0, SQLITE_HEADER.length)).toString("latin1") !== SQLITE_HEADER) {
    throw new Error(`${snapshotPath} does not hold a database; nothing was changed.`);
  }
  const staged = `${dbPath}.restoring`;
  const backups = join(dirname(dbPath), "backups");
  const aside = join(backups, `nimbus-pre-restore-${now.toISOString().replaceAll(":", "-")}.db`);
  const moved: string[] = [];
  try {
    writeFileSync(staged, raw, { mode: 0o600 });
    for (const suffix of SIDECARS) {
      if (!existsSync(dbPath + suffix)) continue;
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      rename(dbPath + suffix, aside + suffix);
      moved.push(suffix);
    }
    rename(staged, dbPath);
  } catch (e) {
    rmSync(staged, { force: true });
    putBack(moved, aside, dbPath, rename);
    throw e;
  }
  return moved.length > 0 ? aside : undefined;
}
