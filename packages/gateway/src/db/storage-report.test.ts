import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { collectStorage } from "./storage-report.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-storage-"));
});
afterEach(() => rmDirWithRetry(dir));

test("empty pages, free disk space, and the databases a restore put aside", () => {
  const db = new Database(join(dir, "nimbus.db"));
  try {
    db.run("CREATE TABLE t (x BLOB)");
    db.run("INSERT INTO t VALUES (zeroblob(1000000))");
    expect(collectStorage(db).emptyBytes).toBe(0);
    expect(collectStorage(db).putAside).toEqual({ count: 0, bytes: 0 });
    db.run("DELETE FROM t");
    mkdirSync(join(dir, "backups"));
    writeFileSync(join(dir, "backups", "nimbus-pre-restore-1.db"), "12345");
    writeFileSync(join(dir, "backups", "nimbus-pre-restore-1.db-wal"), "123");
    writeFileSync(join(dir, "backups", "pre-migration-1-1-a.db.gz"), "1234567");
    const report = collectStorage(db);
    expect(report.emptyBytes).toBeGreaterThan(900_000);
    expect(report.diskFreeBytes).toBeGreaterThan(0);
    expect(report.putAside).toEqual({ count: 1, bytes: 8 });
  } finally {
    db.close();
  }
});

test("a database in memory has no disk", () => {
  const db = new Database(":memory:");
  expect(collectStorage(db)).toMatchObject({ diskFreeBytes: null, putAside: { count: 0 } });
  db.close();
});
