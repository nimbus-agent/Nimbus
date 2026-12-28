import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { OWNER_ONLY_FILE_MODE } from "../platform/owner-only-mode.ts";

/**
 * Phase 9 slice 4c-2: the desktop app's update state (`update-state.json`, written by the app's
 * `desktop_update.rs` before every install) learns which pre-migration backup undoes this version's
 * schema change, so a rollback can restore it before the older gateway starts (an older gateway
 * refuses a newer index, slice 3a).
 *
 * Written from `runIndexedSchemaMigrations`'s `beforeFirstStep`, after the backup and BEFORE the
 * first step. A failure throws, so no step runs: "no record" must keep meaning "this version
 * changed no schema", or a rollback would skip the restore.
 */

export const UPDATE_STATE_FILE = "update-state.json";

/** The backup's file name, as `migration-backup.ts` `writePreMigrationBackup` writes it. */
const BACKUP_NAME = /^pre-migration-\d+-\d+-[0-9a-f-]+\.db\.gz$/;

export type DesktopMigrationRecord = {
  /** The gateway version that migrated: the update's `targetVersion`. */
  forVersion: string;
  /** The schema version before the first step. */
  fromSchema: number;
  /** The backup's file name in `<dataDir>/backups`; null for a version-0 database (no backup). */
  backup: string | null;
  /** ISO-8601 time of the record. */
  at: string;
};

export type RecordDesktopMigrationInput = {
  /** Where the desktop app keeps its update record. */
  runtimeDir: string;
  /** Where the migrated index and its backups are. */
  dataDir: string;
  gatewayVersion: string;
  fromVersion: number;
  backupPath: string | null;
  now?: Date;
};

export type RecordDesktopMigrationResult = "written" | "not-desktop-update" | "kept-earlier";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reads the state; null only when the file does not exist (not a desktop update). */
function readState(path: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read ${UPDATE_STATE_FILE}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${UPDATE_STATE_FILE} is not valid JSON`);
  }
  if (!isRecord(parsed)) throw new Error(`${UPDATE_STATE_FILE} is not a JSON object`);
  return parsed;
}

/** The backup's name, refused unless it is one of ours, directly in `<dataDir>/backups`. */
function backupName(dataDir: string, backupPath: string | null): string | null {
  if (backupPath === null) return null;
  const name = basename(backupPath);
  if (!BACKUP_NAME.test(name)) throw new Error(`unexpected backup name: ${name}`);
  if (resolve(dirname(backupPath)) !== resolve(join(dataDir, "backups"))) {
    throw new Error("the backup is not in the data directory's backups folder");
  }
  return name;
}

/** Temp file in the same folder, owner-only, flushed, then renamed over the state. */
function writeStateAtomically(path: string, state: Record<string, unknown>): void {
  const tmp = join(dirname(path), `.${UPDATE_STATE_FILE}.gateway-${String(process.pid)}.tmp`);
  const fd = openSync(tmp, "w", OWNER_ONLY_FILE_MODE);
  try {
    writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** The backup that a rollback of the desktop app would restore. Throws when the record is unreadable. */
export function rollbackBackup(runtimeDir: string): string | null {
  const migration = readState(join(runtimeDir, UPDATE_STATE_FILE))?.["migration"];
  const name = isRecord(migration) ? migration["backup"] : null;
  return typeof name === "string" ? name : null;
}

export function recordDesktopMigration(
  input: RecordDesktopMigrationInput,
): RecordDesktopMigrationResult {
  const path = join(input.runtimeDir, UPDATE_STATE_FILE);
  const state = readState(path);
  if (state === null) return "not-desktop-update";
  const rollback = state["rollback"];
  if (!isRecord(rollback) || rollback["targetVersion"] !== input.gatewayVersion) {
    return "not-desktop-update";
  }
  const earlier = state["migration"];
  if (isRecord(earlier) && earlier["forVersion"] === input.gatewayVersion) return "kept-earlier";
  const migration: DesktopMigrationRecord = {
    forVersion: input.gatewayVersion,
    fromSchema: input.fromVersion,
    backup: backupName(input.dataDir, input.backupPath),
    at: (input.now ?? new Date()).toISOString(),
  };
  writeStateAtomically(path, { ...state, migration });
  return "written";
}
