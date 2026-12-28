import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";

import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";
import { BUSY_TIMEOUT_MS } from "./writable-pragmas.ts";
import { dbRun, isDatabaseLocked } from "./write.ts";

/** A refusal in words for the owner: nothing was changed. */
export class CompactRefusedError extends Error {
  override readonly name = "CompactRefusedError";
}

/** One volume: its free bytes, and an id that is the same for two folders on the same volume. */
export interface Volume {
  readonly id: number;
  readonly free: number;
}

export interface CompactDeps {
  /** `undefined` when it cannot be measured; then nothing is refused for lack of space. */
  readonly volumeOf: (dir: string) => Volume | undefined;
  /** Where SQLite builds the copy. */
  readonly tempDir: string;
  readonly busyTimeoutMs?: number;
  /** Called once nothing stands in the way, before the long part. */
  readonly onStart?: () => void;
}

export interface CompactReport {
  readonly before: number;
  readonly after: number;
  readonly searchIndexRebuilt: boolean;
}

const pragma = (db: Database, name: string): number =>
  Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0] ?? 0;

/** The database with its write-ahead log: what it takes on the disk. */
function sizeOnDisk(dbPath: string): number {
  return [dbPath, `${dbPath}-wal`].reduce(
    (sum, path) => sum + (existsSync(path) ? statSync(path).size : 0),
    0,
  );
}

const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/**
 * `VACUUM` builds the whole new database in SQLite's temporary folder and then writes it back through the
 * write-ahead log: once the used size there, twice beside the database.
 */
function refuseWithoutSpace(db: Database, dbPath: string, deps: CompactDeps): void {
  const used =
    (pragma(db, "page_count") - pragma(db, "freelist_count")) * pragma(db, "page_size") * 1.1;
  const data = deps.volumeOf(dirname(dbPath));
  const temp = deps.volumeOf(deps.tempDir);
  const together = data !== undefined && data.id === temp?.id;
  const needs: [string, Volume | undefined, number][] = together
    ? [[dirname(dbPath), data, 3 * used]]
    : [
        [dirname(dbPath), data, 2 * used],
        [deps.tempDir, temp, used],
      ];
  for (const [dir, volume, need] of needs) {
    if (volume !== undefined && volume.free < need) {
      throw new CompactRefusedError(
        `Compacting needs ${gigabytes(need)} free on the disk of ${dir}, and ${gigabytes(volume.free)} is free. Nothing was changed.`,
      );
    }
  }
}

/** Compares the full-text index with the items, and builds it again when they differ. */
function repairSearchIndex(db: Database): boolean {
  const present = db.query("SELECT 1 FROM sqlite_master WHERE name = 'item_fts'").get() !== null;
  if (!present) return false;
  try {
    dbRun(db, "INSERT INTO item_fts(item_fts, rank) VALUES ('integrity-check', 1)");
    return false;
  } catch {
    dbRun(db, "INSERT INTO item_fts(item_fts) VALUES ('rebuild')");
    return true;
  }
}

/** Runs `work`; a lock that another program holds is a refusal. */
function unlessLocked(dbPath: string, work: () => void): void {
  try {
    work();
  } catch (err) {
    if (!isDatabaseLocked(err)) throw err;
    throw new CompactRefusedError(
      `Another program is using ${dbPath}. Close it and try again. Nothing was changed.`,
    );
  }
}

/**
 * Writes the database anew without its empty pages. The caller makes sure that no gateway of this profile
 * runs: this holds the write lock from start to end.
 */
export function compactDatabase(dbPath: string, deps: CompactDeps): CompactReport {
  ensureFullSqlite();
  const db = new Database(dbPath, { readwrite: true, create: false });
  try {
    dbRun(db, `PRAGMA busy_timeout = ${String(deps.busyTimeoutMs ?? BUSY_TIMEOUT_MS)}`);
    // On disk, not in memory as the gateway's own connections: this is a copy of the whole database.
    dbRun(db, "PRAGMA temp_store = FILE");
    refuseWithoutSpace(db, dbPath, deps);
    unlessLocked(dbPath, () => {
      dbRun(db, "BEGIN IMMEDIATE");
      dbRun(db, "ROLLBACK");
    });
    deps.onStart?.();
    const before = sizeOnDisk(dbPath);
    unlessLocked(dbPath, () => dbRun(db, "VACUUM"));
    const searchIndexRebuilt = repairSearchIndex(db);
    const checkpoint = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
    if (checkpoint.busy !== 0) {
      throw new Error(
        "The database was compacted, but another program has it open, so its file gets smaller only when that program closes it.",
      );
    }
    return { before, after: sizeOnDisk(dbPath), searchIndexRebuilt };
  } finally {
    db.close();
  }
}

/** SQLite's own order of places for its temporary files. */
export function sqliteTempDir(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  exists: (dir: string) => boolean = existsSync,
): string {
  if (platform === "win32") return tmpdir();
  const places = [env["SQLITE_TMPDIR"], env["TMPDIR"], "/var/tmp", "/usr/tmp", "/tmp"];
  return places.find((dir) => dir !== undefined && dir !== "" && exists(dir)) ?? tmpdir();
}
