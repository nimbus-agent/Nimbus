import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { setupDb } from "../embedding/embedding-worker-db.ts";
import { VEC_AVAILABLE } from "../embedding/testing/pipeline.test-helpers.ts";
import {
  type CompactDeps,
  CompactRefusedError,
  compactDatabase,
  sqliteTempDir,
  type Volume,
} from "./compact.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-compact-"));
  dbPath = join(dir, "nimbus.db");
});
afterEach(() => rmDirWithRetry(dir));

const roomy: CompactDeps = { volumeOf: () => ({ id: 1, free: 1e15 }), tempDir: tmpdir() };

/** 600 items with long texts, two of three deleted again, each with a vector under its own rowid. */
function fill(): void {
  const db = setupDb(dbPath);
  db.transaction(() => {
    const item = db.query(
      `INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at)
       VALUES (?, 'github', 'issue', ?, ?, ?, 1, 1)`,
    );
    for (let i = 1; i <= 600; i += 1) {
      item.run(`github:${i}`, String(i), `Ticket number${i}`, `lorem ipsum ${i} `.repeat(300));
      if (VEC_AVAILABLE) {
        db.query("INSERT INTO vec_items_384(rowid, embedding) VALUES (?, vec_f32(?))").run(
          BigInt(i),
          new Float32Array(384).fill(i / 600),
        );
      }
    }
    db.run("DELETE FROM item WHERE CAST(external_id AS INTEGER) % 3 <> 0");
  })();
  db.close();
}

/** What must be the same before and after. */
function content(): unknown {
  const db = setupDb(dbPath);
  try {
    return {
      items: db.query("SELECT rowid, id, title, body FROM item ORDER BY rowid").all(),
      found: db.query("SELECT rowid FROM item_fts WHERE item_fts MATCH 'number300'").all(),
      vectors: VEC_AVAILABLE
        ? db.query("SELECT rowid, embedding FROM vec_items_384 ORDER BY rowid").all()
        : [],
    };
  } finally {
    db.close();
  }
}

describe("compactDatabase", () => {
  test("the file gets smaller and everything in it stays the same", () => {
    fill();
    const before = content();
    const report = compactDatabase(dbPath, roomy);
    expect(report.after).toBeLessThan(report.before * 0.8);
    expect(report.after).toBe(statSync(dbPath).size);
    expect(report.searchIndexRebuilt).toBe(false);
    expect(content()).toEqual(before);
  });

  test("a search index that does not match the items is built again", () => {
    fill();
    const db = setupDb(dbPath);
    db.run("INSERT INTO item_fts(item_fts) VALUES ('delete-all')");
    db.close();
    expect(compactDatabase(dbPath, roomy).searchIndexRebuilt).toBe(true);
    expect((content() as { found: unknown[] }).found).toHaveLength(1);
  });

  test("while another connection writes it refuses and changes nothing", () => {
    fill();
    const size = statSync(dbPath).size;
    const other = new Database(dbPath);
    other.run("BEGIN IMMEDIATE");
    try {
      let started = false;
      const onStart = (): void => {
        started = true;
      };
      expect(() => compactDatabase(dbPath, { ...roomy, busyTimeoutMs: 50, onStart })).toThrow(
        /Another program is using .* Nothing was changed/,
      );
      expect(started).toBe(false);
    } finally {
      other.run("ROLLBACK");
      other.close();
    }
    expect(statSync(dbPath).size).toBe(size);
  });

  test("while another connection reads it says that the file gets smaller later", () => {
    fill();
    const reader = new Database(dbPath);
    reader.run("BEGIN");
    reader.query("SELECT COUNT(*) FROM item").get();
    try {
      expect(() => compactDatabase(dbPath, { ...roomy, busyTimeoutMs: 50 })).toThrow(
        /was compacted, but another program has it open/,
      );
    } finally {
      reader.run("ROLLBACK");
      reader.close();
    }
  });

  test("a database without a text search index is only compacted", () => {
    const db = new Database(dbPath);
    db.run("CREATE TABLE t (x)");
    db.close();
    expect(compactDatabase(dbPath, roomy).searchIndexRebuilt).toBe(false);
  });

  test("a missing file is not created", () => {
    expect(() => compactDatabase(join(dir, "none.db"), roomy)).toThrow();
    expect(() => statSync(join(dir, "none.db"))).toThrow();
  });
});

describe("free space", () => {
  /** Used size of the test database, about 0.6 to 5 MB. */
  const tryWith = (volumeOf: (dir: string) => Volume | undefined) => () =>
    compactDatabase(dbPath, { volumeOf, tempDir: "the-temp-folder" });

  test("too little on the database's disk, on the temporary folder's, or on one that holds both", () => {
    fill();
    const db = new Database(dbPath);
    const used = db
      .query(
        "SELECT (page_count - freelist_count) * page_size AS b FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
      )
      .get() as { b: number };
    db.close();
    const free = (data: number, temp: number, sameDisk = false) =>
      tryWith((d) =>
        d === "the-temp-folder"
          ? { id: sameDisk ? 1 : 2, free: temp * used.b }
          : { id: 1, free: data * used.b },
      );
    expect(free(2, 9)).toThrow(CompactRefusedError);
    expect(free(9, 1)).toThrow(/the-temp-folder.*Nothing was changed/);
    expect(free(3, 3, true)).toThrow(CompactRefusedError);
    expect(free(2.3, 1.2)).not.toThrow();
  });

  test("a disk that cannot be measured refuses nothing", () => {
    fill();
    expect(tryWith(() => undefined)).not.toThrow();
  });
});

test("the temporary folder is the one SQLite takes", () => {
  const all = () => true;
  expect(statSync(sqliteTempDir()).isDirectory()).toBe(true);
  expect(sqliteTempDir("win32", { TMPDIR: "/x" }, all)).toBe(tmpdir());
  expect(sqliteTempDir("linux", { SQLITE_TMPDIR: "/a", TMPDIR: "/b" }, all)).toBe("/a");
  expect(sqliteTempDir("linux", { TMPDIR: "/b" }, all)).toBe("/b");
  expect(sqliteTempDir("linux", {}, all)).toBe("/var/tmp");
  expect(sqliteTempDir("darwin", { TMPDIR: "/gone" }, (d) => d === "/tmp")).toBe("/tmp");
  expect(sqliteTempDir("linux", {}, () => false)).toBe(tmpdir());
});
