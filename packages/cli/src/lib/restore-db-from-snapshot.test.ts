import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { restoreDbFromSnapshot } from "./restore-db-from-snapshot.ts";

describe("restoreDbFromSnapshot", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-restore-db-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("throws when the snapshot path does not exist", () => {
    const missing = join(dir, "does-not-exist.db.gz");
    const target = join(dir, "nimbus.db");
    expect(() => restoreDbFromSnapshot(missing, target)).toThrow();
    expect(existsSync(target)).toBe(false);
  });

  it("restores a valid gzipped SQLite snapshot to the target path", () => {
    const sourcePath = join(dir, "source.db");
    const source = new Database(sourcePath);
    source.exec("CREATE TABLE marker (id INTEGER PRIMARY KEY, val TEXT NOT NULL)");
    source.run("INSERT INTO marker (id, val) VALUES (?, ?)", [42, "phase6-task5"]);
    source.close();

    const raw = readFileSync(sourcePath);
    const gzipped = Bun.gzipSync(raw);
    const snapshot = join(dir, "snapshot.db.gz");
    writeFileSync(snapshot, gzipped);

    const target = join(dir, "restored.db");
    restoreDbFromSnapshot(snapshot, target);

    expect(existsSync(target)).toBe(true);

    const restored = new Database(target);
    const row = restored
      .query<{ id: number; val: string }, []>("SELECT id, val FROM marker WHERE id = 42")
      .get();
    restored.close();
    expect(row).toEqual({ id: 42, val: "phase6-task5" });
  });

  it("overwrites an existing target file (in-place restore)", () => {
    const target = join(dir, "live.db");
    writeFileSync(target, Buffer.from("stale bytes"));

    const sourcePath = join(dir, "fresh.db");
    const source = new Database(sourcePath);
    source.exec("CREATE TABLE marker (id INTEGER PRIMARY KEY)");
    source.run("INSERT INTO marker (id) VALUES (1)");
    source.close();
    const snapshot = join(dir, "fresh.db.gz");
    writeFileSync(snapshot, Bun.gzipSync(readFileSync(sourcePath)));

    restoreDbFromSnapshot(snapshot, target);

    const restored = new Database(target);
    const row = restored.query<{ id: number }, []>("SELECT id FROM marker").get();
    restored.close();
    expect(row?.id).toBe(1);
  });

  it("throws when the snapshot is corrupted (not a gzip stream)", () => {
    const snapshot = join(dir, "garbage.db.gz");
    writeFileSync(snapshot, Buffer.from("this is not a gzip stream — just plain bytes"));
    const target = join(dir, "should-not-appear.db");
    expect(() => restoreDbFromSnapshot(snapshot, target)).toThrow();
    expect(existsSync(target)).toBe(false);
  });

  it("throws when the snapshot has a valid gzip header but truncated body", () => {
    const original = Bun.gzipSync(Buffer.from("hello"));
    const truncated = original.subarray(0, Math.max(1, original.byteLength - 4));
    const snapshot = join(dir, "truncated.db.gz");
    writeFileSync(snapshot, truncated);
    const target = join(dir, "truncated-target.db");
    expect(() => restoreDbFromSnapshot(snapshot, target)).toThrow();
  });

  /** A database with 30 rows and a snapshot of it, then a WAL with later changes, as a crash leaves it. */
  function crashedDatabase(): { snapshot: string; target: string } {
    const livePath = join(dir, "running.db");
    const live = new Database(livePath, { create: true });
    live.run("PRAGMA journal_mode = WAL");
    live.run("PRAGMA wal_autocheckpoint = 0");
    live.run("CREATE TABLE item (id INTEGER PRIMARY KEY, v TEXT)");
    for (let i = 0; i < 30; i++) live.run("INSERT INTO item (v) VALUES ('old')");
    live.run("PRAGMA wal_checkpoint(TRUNCATE)");
    live.run(`VACUUM INTO '${join(dir, "copy.db").replaceAll("\\", "/")}'`);
    const snapshot = join(dir, "copy.db.gz");
    writeFileSync(snapshot, Bun.gzipSync(readFileSync(join(dir, "copy.db"))));
    live.run("DELETE FROM item WHERE id > 10");
    const target = join(dir, "nimbus.db");
    copyFileSync(livePath, target);
    copyFileSync(`${livePath}-wal`, `${target}-wal`);
    live.close();
    return { snapshot, target };
  }

  const NOW = new Date("2026-12-28T10:00:00.000Z");
  const ASIDE = "nimbus-pre-restore-2026-12-28T10-00-00.000Z.db";

  it("does not let changes left by a crash play back into the restored database", () => {
    const { snapshot, target } = crashedDatabase();
    const previous = restoreDbFromSnapshot(snapshot, target, NOW);

    expect(previous).toBe(join(dir, "backups", ASIDE));
    expect(readdirSync(join(dir, "backups")).toSorted()).toEqual([ASIDE, `${ASIDE}-wal`]);
    const restored = new Database(target);
    const row = restored.query<{ n: number }, []>("SELECT count(*) AS n FROM item").get();
    restored.close();
    expect(row?.n).toBe(30);
  });

  it("puts the current files back when the restored one cannot be moved into place", () => {
    const { snapshot, target } = crashedDatabase();
    const before = readFileSync(target);
    const rename = (from: string, to: string): void => {
      if (from.endsWith(".restoring")) throw new Error("file in use");
      renameSync(from, to);
    };
    expect(() => restoreDbFromSnapshot(snapshot, target, NOW, rename)).toThrow("file in use");
    expect(readFileSync(target).equals(before)).toBe(true);
    expect(existsSync(`${target}-wal`)).toBe(true);
    expect(existsSync(`${target}.restoring`)).toBe(false);
  });

  it("names the files when they cannot be put back", () => {
    const { snapshot, target } = crashedDatabase();
    const rename = (from: string, to: string): void => {
      if (from.endsWith(".restoring") || from.includes("backups")) throw new Error("file in use");
      renameSync(from, to);
    };
    expect(() => restoreDbFromSnapshot(snapshot, target, NOW, rename)).toThrow(
      /Move these files back.*nimbus-pre-restore.*nimbus\.db-wal/s,
    );
  });

  it("refuses a gzip file that holds no database and changes nothing", () => {
    const target = join(dir, "nimbus.db");
    writeFileSync(target, "current");
    const snapshot = join(dir, "notes.db.gz");
    writeFileSync(snapshot, Bun.gzipSync(Buffer.from("just some notes")));
    expect(() => restoreDbFromSnapshot(snapshot, target)).toThrow("does not hold a database");
    expect(readFileSync(target, "utf8")).toBe("current");
  });

  it("returns undefined when there was no database before", () => {
    const { snapshot } = crashedDatabase();
    expect(restoreDbFromSnapshot(snapshot, join(dir, "new.db"))).toBeUndefined();
  });
});
