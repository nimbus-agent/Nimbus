import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../../../test/helpers/rm-dir-with-retry.ts";
import { setupDb } from "../../embedding/embedding-worker-db.ts";
import { openGatewaySqlite } from "../../platform/assemble/index-boot.ts";
import { LocalIndex } from "../local-index.ts";
import { runIndexedSchemaMigrations } from "./runner.ts";
import {
  INDEX_SCHEMA_NEWER_CODE,
  IndexSchemaNewerError,
  readIndexedUserVersion,
  refuseNewerIndexFile,
  refuseNewerIndexSchema,
} from "./schema-refusal.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-schema-refusal-"));
});

afterEach(() => {
  rmDirWithRetry(dir);
});

/** A rollback-journal database file at `version`, closed again. */
function makeNewerIndex(path: string, version: number): void {
  const db = new Database(path);
  db.run("PRAGMA journal_mode = DELETE");
  db.run(`PRAGMA user_version = ${String(version)}`);
  db.close();
}

function inspect(path: string): { journal: string; version: number; tables: string[] } {
  const db = new Database(path, { readonly: true });
  const journal = (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  const tables = (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
  ).map((r) => r.name);
  db.close();
  return { journal, version, tables };
}

function caughtOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe("readIndexedUserVersion", () => {
  test("returns 0 on a fresh database and the set value afterwards", () => {
    const db = new Database(":memory:");
    expect(readIndexedUserVersion(db)).toBe(0);
    db.exec("PRAGMA user_version = 5");
    expect(readIndexedUserVersion(db)).toBe(5);
    db.close();
  });
});

describe("refuseNewerIndexSchema", () => {
  test("newer version is refused with both numbers", () => {
    const path = join(dir, "a.db");
    const db = new Database(path);
    db.run("PRAGMA user_version = 120");
    const err = caughtOf(() => refuseNewerIndexSchema(db, 115));
    db.close();
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const e = err as IndexSchemaNewerError;
    expect(e.foundVersion).toBe(120);
    expect(e.supportedVersion).toBe(115);
    expect(e.code).toBe("ERR_INDEX_SCHEMA_NEWER");
    expect(INDEX_SCHEMA_NEWER_CODE).toBe("ERR_INDEX_SCHEMA_NEWER");
    expect(e.name).toBe("IndexSchemaNewerError");
    expect(e.message).toBe(
      "ERR_INDEX_SCHEMA_NEWER: the Nimbus index uses schema V120, but this Nimbus supports up to V115. It was written by a newer Nimbus; install that version or newer. The index was not changed.",
    );
  });

  test("equal version is accepted", () => {
    const db = new Database(join(dir, "b.db"));
    db.run("PRAGMA user_version = 115");
    expect(() => refuseNewerIndexSchema(db, 115)).not.toThrow();
    db.close();
  });
});

describe("a newer index gets no schema, data or journal-mode change", () => {
  test("runIndexedSchemaMigrations changes nothing in a newer index", () => {
    const path = join(dir, "nimbus.db");
    const backupDir = join(dir, "backups");
    makeNewerIndex(path, LocalIndex.SCHEMA_VERSION + 1);
    const db = new Database(path);
    const err = caughtOf(() =>
      runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION, { backupDir, dbPath: path }),
    );
    db.close();
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const after = inspect(path);
    expect(after.tables).not.toContain("_schema_migrations");
    expect(after.version).toBe(LocalIndex.SCHEMA_VERSION + 1);
    expect(after.journal).toBe("delete");
    expect(existsSync(backupDir)).toBe(false);
  });

  test("openGatewaySqlite refuses before converting the journal mode", () => {
    const path = join(dir, "nimbus.db");
    makeNewerIndex(path, LocalIndex.SCHEMA_VERSION + 1);
    const sidecarStops: Array<() => void> = [];
    const err = caughtOf(() => openGatewaySqlite(dir, sidecarStops));
    for (const stop of sidecarStops) stop();
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const after = inspect(path);
    expect(after.journal).toBe("delete");
    expect(after.version).toBe(LocalIndex.SCHEMA_VERSION + 1);
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });

  test("embedding worker setupDb refuses before its pragmas", () => {
    const sub = join(dir, "worker");
    mkdirSync(sub);
    const path = join(sub, "nimbus.db");
    makeNewerIndex(path, LocalIndex.SCHEMA_VERSION + 1);
    const err = caughtOf(() => setupDb(path));
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const after = inspect(path);
    expect(after.journal).toBe("delete");
    expect(after.version).toBe(LocalIndex.SCHEMA_VERSION + 1);
    expect(after.tables).not.toContain("_schema_migrations");
    expect(existsSync(join(sub, "backups"))).toBe(false);
  });
});

describe("a WAL-mode newer index with a leftover -wal", () => {
  const sha = (path: string): string =>
    createHash("sha256").update(readFileSync(path)).digest("hex");

  /**
   * A WAL index at SCHEMA_VERSION + 1 whose last rows live ONLY in `-wal`, with NO live connection
   * (a crashed gateway's leftover). Snapshot db + wal while the writer is open, close the writer
   * (which checkpoints and deletes the -wal), then restore the snapshot.
   */
  function makeOrphanWalIndex(path: string): void {
    const writer = new Database(path);
    writer.run("PRAGMA journal_mode = WAL");
    writer.run("PRAGMA wal_autocheckpoint = 0");
    writer.run("CREATE TABLE marker (v TEXT)");
    writer.run("INSERT INTO marker VALUES ('kept')");
    writer.run(`PRAGMA user_version = ${String(LocalIndex.SCHEMA_VERSION + 1)}`);
    const dbBytes = readFileSync(path);
    const walBytes = readFileSync(`${path}-wal`);
    writer.close();
    for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
    writeFileSync(path, dbBytes);
    writeFileSync(`${path}-wal`, walBytes);
    expect(existsSync(`${path}-wal`)).toBe(true);
  }

  for (const [name, open] of [
    [
      "openGatewaySqlite",
      (d: string) => {
        const sidecarStops: Array<() => void> = [];
        try {
          openGatewaySqlite(d, sidecarStops);
        } finally {
          for (const stop of sidecarStops) stop();
        }
      },
    ],
    ["setupDb", (d: string) => setupDb(join(d, "nimbus.db"))],
    [
      "refuseNewerIndexFile",
      (d: string) => refuseNewerIndexFile(join(d, "nimbus.db"), LocalIndex.SCHEMA_VERSION),
    ],
  ] as const) {
    test(`${name} refuses without checkpointing the -wal into nimbus.db`, () => {
      const path = join(dir, "nimbus.db");
      makeOrphanWalIndex(path);
      const before = [sha(path), sha(`${path}-wal`)];
      const err = caughtOf(() => open(dir));
      expect(err).toBeInstanceOf(IndexSchemaNewerError);
      expect(existsSync(`${path}-wal`)).toBe(true);
      expect([sha(path), sha(`${path}-wal`)]).toEqual(before);
      expect(existsSync(join(dir, "backups"))).toBe(false);
      // Only now open it again: the rows were in the leftover -wal and are intact.
      const check = new Database(path, { readonly: true });
      const version = (check.query("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(version).toBe(LocalIndex.SCHEMA_VERSION + 1);
      expect(check.query("SELECT v FROM marker").get()).toEqual({ v: "kept" });
      expect(
        (check.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
      ).toBe("wal");
      check.close();
    });
  }

  test("a missing file is a fresh install: nothing to refuse and nothing created", () => {
    const path = join(dir, "absent.db");
    expect(refuseNewerIndexFile(path, LocalIndex.SCHEMA_VERSION)).toBe("absent");
    expect(existsSync(path)).toBe(false);
  });
});

describe("a rollback-journal index with a hot journal (a crash mid-write)", () => {
  const sha = (path: string): string =>
    createHash("sha256").update(readFileSync(path)).digest("hex");

  /**
   * A rollback-journal index at `version` holding one committed `marker` row, left as a crash
   * mid-transaction leaves it: uncommitted pages spilled into `nimbus.db` and the originals in a
   * hot `nimbus.db-journal`. Snapshot both while the transaction is open (a tiny cache forces the
   * spill), roll back and close, then restore the snapshot: the same bytes a killed writer leaves.
   */
  function makeHotJournalIndex(path: string, version: number): void {
    const writer = new Database(path);
    writer.run("PRAGMA journal_mode = DELETE");
    writer.run("CREATE TABLE marker (v TEXT)");
    writer.run("INSERT INTO marker VALUES ('committed')");
    writer.run(`PRAGMA user_version = ${String(version)}`);
    writer.run("PRAGMA cache_size = 1");
    writer.run("BEGIN");
    for (let i = 0; i < 500; i++) {
      writer.run("INSERT INTO marker VALUES (?)", [`uncommitted-${"x".repeat(200)}-${String(i)}`]);
    }
    const dbBytes = readFileSync(path);
    const journalBytes = readFileSync(`${path}-journal`);
    writer.run("ROLLBACK");
    writer.close();
    for (const f of [path, `${path}-journal`]) rmSync(f, { force: true });
    writeFileSync(path, dbBytes);
    writeFileSync(`${path}-journal`, journalBytes);
    assertHotJournal(path);
  }

  /**
   * Self-validation: the journal exists with a live (non-zeroed) header, and a read-only handle
   * cannot read the file because of it. Without this the tests below could pass on a journal
   * SQLite would ignore.
   */
  function assertHotJournal(path: string): void {
    const journal = readFileSync(`${path}-journal`);
    expect(journal.length).toBeGreaterThan(28);
    expect(journal.subarray(0, 8).equals(Buffer.alloc(8))).toBe(false);
    const ro = new Database(path, { readonly: true });
    const err = caughtOf(() => ro.query("PRAGMA user_version").get());
    ro.close();
    expect((err as { code?: unknown } | undefined)?.code).toBe("SQLITE_READONLY_ROLLBACK");
  }

  function committedRows(path: string): number {
    const db = new Database(path, { readonly: true });
    const n = (db.query("SELECT count(*) AS n FROM marker").get() as { n: number }).n;
    db.close();
    return n;
  }

  test("the read-only probe defers on a hot journal and changes nothing", () => {
    const path = join(dir, "nimbus.db");
    makeHotJournalIndex(path, LocalIndex.SCHEMA_VERSION + 1);
    const before = [sha(path), sha(`${path}-journal`)];
    expect(refuseNewerIndexFile(path, LocalIndex.SCHEMA_VERSION)).toBe("hot-journal");
    expect([sha(path), sha(`${path}-journal`)]).toEqual(before);
  });

  for (const [name, open, dbIn] of [
    [
      "openGatewaySqlite",
      (d: string) => {
        const sidecarStops: Array<() => void> = [];
        let opened: ReturnType<typeof openGatewaySqlite> | undefined;
        try {
          opened = openGatewaySqlite(d, sidecarStops);
        } finally {
          for (const stop of sidecarStops) stop();
          opened?.db.close();
        }
      },
      (d: string) => d,
    ],
    [
      "setupDb",
      (d: string) => {
        setupDb(join(d, "nimbus.db")).close();
      },
      (d: string) => {
        const sub = join(d, "worker");
        mkdirSync(sub);
        return sub;
      },
    ],
  ] as const) {
    test(`${name} recovers and opens a SUPPORTED index with a hot journal`, () => {
      const sub = dbIn(dir);
      const path = join(sub, "nimbus.db");
      makeHotJournalIndex(path, 0);
      const err = caughtOf(() => open(sub));
      expect(err).toBeUndefined();
      expect(existsSync(`${path}-journal`)).toBe(false);
      expect(committedRows(path)).toBe(1);
      expect(inspect(path).version).toBe(LocalIndex.SCHEMA_VERSION);
    });

    test(`${name} still refuses a NEWER index with a hot journal, changing nothing else`, () => {
      const sub = dbIn(dir);
      const path = join(sub, "nimbus.db");
      makeHotJournalIndex(path, LocalIndex.SCHEMA_VERSION + 1);
      const err = caughtOf(() => open(sub));
      expect(err).toBeInstanceOf(IndexSchemaNewerError);
      const after = inspect(path);
      expect(after.journal).toBe("delete");
      expect(after.version).toBe(LocalIndex.SCHEMA_VERSION + 1);
      expect(after.tables).not.toContain("_schema_migrations");
      expect(existsSync(`${path}-wal`)).toBe(false);
      expect(existsSync(join(sub, "backups"))).toBe(false);
      // The only change is SQLite's crash recovery: back to the last committed state.
      expect(committedRows(path)).toBe(1);
    });
  }
});
