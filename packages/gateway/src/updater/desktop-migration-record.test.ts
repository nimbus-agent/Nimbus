import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordDesktopMigration,
  rollbackBackup,
  UPDATE_STATE_FILE,
} from "./desktop-migration-record.ts";

const NAME = "pre-migration-115-1765400000000-0a1b2c3d-1111-2222-3333-444455556666.db.gz";
const NOW = new Date("2026-12-10T12:00:00.000Z");

describe("recordDesktopMigration (Phase 9 slice 4c-2)", () => {
  let dataDir: string;
  let statePath: string;
  let backupPath: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "nimbus-desktop-migration-"));
    statePath = join(dataDir, UPDATE_STATE_FILE);
    backupPath = join(dataDir, "backups", NAME);
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const write = (state: unknown): void => writeFileSync(statePath, JSON.stringify(state));
  const read = (): Record<string, unknown> =>
    JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
  const record = (overrides: Partial<Parameters<typeof recordDesktopMigration>[0]> = {}) =>
    recordDesktopMigration({
      runtimeDir: dataDir,
      dataDir,
      gatewayVersion: "12.5.0",
      fromVersion: 114,
      backupPath,
      now: NOW,
      ...overrides,
    });
  const desktopUpdate = {
    rollback: { previousVersion: "12.4.0", targetVersion: "12.5.0", startedAt: 1 },
    futureField: { kept: true },
  };

  it("no state file: not a desktop update, nothing written", () => {
    expect(record()).toBe("not-desktop-update");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("writes the record after a desktop update to this version, keeping every other field", () => {
    write(desktopUpdate);
    expect(record()).toBe("written");
    expect(read()).toEqual({
      ...desktopUpdate,
      migration: { forVersion: "12.5.0", fromSchema: 114, backup: NAME, at: NOW.toISOString() },
    });
    expect(readdirSync(dataDir)).toEqual([UPDATE_STATE_FILE]);
  });

  it("a version-0 database records a null backup", () => {
    write(desktopUpdate);
    record({ fromVersion: 0, backupPath: null });
    expect(read()["migration"]).toEqual({
      forVersion: "12.5.0",
      fromSchema: 0,
      backup: null,
      at: NOW.toISOString(),
    });
  });

  it("an update to another version, or no rollback record, writes nothing", () => {
    write({ rollback: { previousVersion: "12.3.0", targetVersion: "12.4.0", startedAt: 1 } });
    expect(record()).toBe("not-desktop-update");
    expect(read()["migration"]).toBeUndefined();
    write({ lastError: { targetVersion: "12.5.0", message: "x", at: 1 } });
    expect(record()).toBe("not-desktop-update");
  });

  it("keeps the first record for this version: that migration is the one to undo", () => {
    const first = { forVersion: "12.5.0", fromSchema: 110, backup: NAME, at: "earlier" };
    write({ ...desktopUpdate, migration: first });
    expect(record({ fromVersion: 114 })).toBe("kept-earlier");
    expect(read()["migration"]).toEqual(first);
  });

  it("fails closed on a state it cannot read: corrupt JSON, a non-object, a folder", () => {
    writeFileSync(statePath, "{ not json");
    expect(() => record()).toThrow("not valid JSON");
    write([1, 2]);
    expect(() => record()).toThrow("not a JSON object");
    rmSync(statePath);
    mkdirSync(statePath);
    expect(() => record()).toThrow(`cannot read ${UPDATE_STATE_FILE}`);
  });

  it("refuses a backup that is not ours or not in <dataDir>/backups", () => {
    write(desktopUpdate);
    expect(() => record({ backupPath: join(dataDir, "backups", "evil.db.gz") })).toThrow(
      "unexpected backup name",
    );
    expect(() => record({ backupPath: join(dataDir, "elsewhere", NAME) })).toThrow(
      "not in the data directory's backups folder",
    );
    expect(read()["migration"]).toBeUndefined();
  });

  it("names the backup a rollback needs, and throws on a record it cannot read", () => {
    expect(rollbackBackup(dataDir)).toBeNull();
    write(desktopUpdate);
    expect(rollbackBackup(dataDir)).toBeNull();
    record();
    expect(rollbackBackup(dataDir)).toBe(NAME);
    writeFileSync(statePath, "{ not json");
    expect(() => rollbackBackup(dataDir)).toThrow("not valid JSON");
  });

  it.skipIf(process.platform === "win32")("writes the state owner-only", () => {
    write(desktopUpdate);
    record();
    expect(statSync(statePath).mode & 0o077).toBe(0);
  });
});
