import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptIndexFile } from "../db/index-stream-crypto.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";
import {
  commitIndexRestore,
  discardIndexRestore,
  PENDING_RESTORE_NAME,
  stageIndexRestore,
} from "./data-import-index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-import-index-"));
  dirs.push(d);
  return d;
}

/** A small SQLite file with `user_version` set, encrypted with `headerVersion` in its header. */
async function payload(
  d: string,
  dek: Buffer,
  userVersion: number,
  headerVersion: number,
): Promise<string> {
  ensureFullSqlite();
  const src = join(d, "src.db");
  const db = new Database(src);
  db.run("CREATE TABLE t (x INTEGER)");
  db.run("INSERT INTO t VALUES (1)");
  db.run(`PRAGMA user_version = ${String(userVersion)}`);
  db.close();
  const enc = join(d, "index.db.enc");
  await encryptIndexFile(src, enc, dek, headerVersion);
  return enc;
}

const partialOf = (d: string): string => join(d, `${PENDING_RESTORE_NAME}.partial`);

describe("staging a backup's index", () => {
  test("stages a checked copy, and commit marks it for the next start", async () => {
    const d = scratch();
    const dek = randomBytes(32);
    const enc = await payload(d, dek, 7, 7);
    const partial = await stageIndexRestore({
      payloadPath: enc,
      dataDir: d,
      dek,
      schemaVersion: 7,
    });
    expect(partial).toBe(partialOf(d));
    expect(existsSync(partial)).toBe(true);
    commitIndexRestore(partial, d);
    expect(existsSync(partial)).toBe(false);
    expect(existsSync(join(d, PENDING_RESTORE_NAME))).toBe(true);
  });

  test("replaces a leftover partial file from an earlier attempt", async () => {
    const d = scratch();
    const dek = randomBytes(32);
    const enc = await payload(d, dek, 7, 7);
    writeFileSync(partialOf(d), "left over");
    await stageIndexRestore({ payloadPath: enc, dataDir: d, dek, schemaVersion: 7 });
    expect(existsSync(partialOf(d))).toBe(true);
  });

  test("refuses a payload whose header disagrees with the manifest, writing nothing", async () => {
    const d = scratch();
    const dek = randomBytes(32);
    const enc = await payload(d, dek, 7, 8);
    await expect(
      stageIndexRestore({ payloadPath: enc, dataDir: d, dek, schemaVersion: 7 }),
    ).rejects.toThrow("schema V8, but the backup says V7");
    expect(existsSync(partialOf(d))).toBe(false);
  });

  test("refuses a database whose own user_version disagrees, and removes the partial file", async () => {
    const d = scratch();
    const dek = randomBytes(32);
    const enc = await payload(d, dek, 6, 7);
    await expect(
      stageIndexRestore({ payloadPath: enc, dataDir: d, dek, schemaVersion: 7 }),
    ).rejects.toThrow("backup index is schema V6, but the backup says V7");
    expect(existsSync(partialOf(d))).toBe(false);
  });

  test("refuses a payload that decrypts to something other than SQLite", async () => {
    const d = scratch();
    const dek = randomBytes(32);
    writeFileSync(join(d, "src"), randomBytes(8192));
    const enc = join(d, "index.db.enc");
    await encryptIndexFile(join(d, "src"), enc, dek, 7);
    await expect(
      stageIndexRestore({ payloadPath: enc, dataDir: d, dek, schemaVersion: 7 }),
    ).rejects.toThrow();
    expect(existsSync(partialOf(d))).toBe(false);
  });

  test("discard removes a staged file and ignores null", () => {
    const d = scratch();
    writeFileSync(partialOf(d), "x");
    discardIndexRestore(null);
    expect(existsSync(partialOf(d))).toBe(true);
    discardIndexRestore(partialOf(d));
    expect(existsSync(partialOf(d))).toBe(false);
  });
});
