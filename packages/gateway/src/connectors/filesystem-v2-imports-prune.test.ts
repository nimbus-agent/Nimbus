import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPLACE_ITEM_SET_MAX_KEEP } from "../index/item-set-store.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  createImportRun,
  finishImportRun,
  type ImportFsReaders,
  NODE_IMPORT_FS_READERS,
} from "./filesystem-v2-imports.ts";
import { createFilesystemV2Syncable } from "./filesystem-v2-sync.ts";
import { decodeNimbusJsonCursorPayload, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

function root(dir: string, codeIndex = true) {
  return {
    path: dir,
    gitAware: false,
    codeIndex,
    dependencyGraph: false,
    mediaIndex: false,
    exclude: ["node_modules", ".git"],
  };
}

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-prune-"));
  writeFileSync(join(dir, "keep.ts"), `import x from "keep-dep";\n`);
  writeFileSync(join(dir, "gone.ts"), `import y from "gone-dep";\n`);
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "deep.py"), "import numpy\n");
  return dir;
}

function importFiles(db: Database): string[] {
  const rows = db
    .query(
      "SELECT metadata FROM item WHERE service = 'filesystem' AND type = 'code_import' ORDER BY external_id",
    )
    .all() as { metadata: string }[];
  return rows.map((r) => (JSON.parse(r.metadata) as { file: string }).file).sort();
}

/** Bumps a file's mtime to a fixed later instant, so the mtime gate always sees a change. */
function touchLater(path: string): void {
  const later = new Date(Date.now() + 60_000);
  utimesSync(path, later, later);
}

type Run = { cursor: string | null; deleted: number };

async function runSync(
  db: Database,
  roots: ReturnType<typeof root>[],
  cursor: string | null,
  importReaders?: ImportFsReaders,
): Promise<Run> {
  const sync = createFilesystemV2Syncable({
    roots,
    ...(importReaders === undefined ? {} : { importReaders }),
  });
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), cursor);
  return { cursor: r.cursor, deleted: r.itemsDeleted };
}

/** Readers that fail for any path ending with `failing` (a path suffix, so it holds on every OS). */
function failingReaders(which: keyof ImportFsReaders, failing: string): ImportFsReaders {
  const fails = (p: string): boolean => p.replaceAll("\\", "/").endsWith(failing);
  return {
    readdir: (dir) => {
      if (which === "readdir" && fails(dir)) throw new Error("EACCES readdir");
      return NODE_IMPORT_FS_READERS.readdir(dir);
    },
    mtimeMs: (p) => {
      if (which === "mtimeMs" && fails(p)) throw new Error("EACCES stat");
      return NODE_IMPORT_FS_READERS.mtimeMs(p);
    },
    readText: (p) => {
      if (which === "readText" && fails(p)) throw new Error("EACCES read");
      return NODE_IMPORT_FS_READERS.readText(p);
    },
  };
}

describe("stale code_import items are removed", () => {
  test("a file edited to drop every import loses its item", async () => {
    const dir = tempRoot();
    const db = createMemoryIndexDb();
    const first = await runSync(db, [root(dir)], null);
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    writeFileSync(join(dir, "gone.ts"), "export const nothing = 1;\n");
    touchLater(join(dir, "gone.ts"));
    const second = await runSync(db, [root(dir)], first.cursor);
    expect(importFiles(db)).toEqual(["keep.ts", "sub/deep.py"]);
    expect(second.deleted).toBe(1);
    db.close();
  });

  test("a deleted file loses its item; unchanged files are skipped by mtime and kept", async () => {
    const dir = tempRoot();
    const db = createMemoryIndexDb();
    const first = await runSync(db, [root(dir)], null);
    unlinkSync(join(dir, "gone.ts"));
    const reads: string[] = [];
    const counting: ImportFsReaders = {
      ...NODE_IMPORT_FS_READERS,
      readText: (p) => {
        reads.push(p);
        return NODE_IMPORT_FS_READERS.readText(p);
      },
    };
    const second = await runSync(db, [root(dir)], first.cursor, counting);
    expect(reads).toEqual([]);
    expect(importFiles(db)).toEqual(["keep.ts", "sub/deep.py"]);
    expect(second.deleted).toBe(1);
    db.close();
  });

  test("the cursor records importMtimes, and a cursor written before it re-indexes", async () => {
    const dir = tempRoot();
    const db = createMemoryIndexDb();
    const first = await runSync(db, [root(dir)], null);
    const payload = decodeNimbusJsonCursorPayload(first.cursor ?? "", "nimbus-fsv2:") as {
      importMtimes?: Record<string, Record<string, number>>;
    };
    const files = Object.values(payload.importMtimes ?? {}).flatMap((m) => Object.keys(m));
    expect(files.sort()).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    const old = encodeNimbusJsonCursor("nimbus-fsv2:", { tips: {}, codeMtimes: {} });
    const reads: string[] = [];
    const counting: ImportFsReaders = {
      ...NODE_IMPORT_FS_READERS,
      readText: (p) => {
        reads.push(p);
        return NODE_IMPORT_FS_READERS.readText(p);
      },
    };
    await runSync(db, [root(dir)], old, counting);
    expect(reads).toHaveLength(3);
    db.close();
  });
});

describe("an incomplete tick never prunes", () => {
  async function seeded(): Promise<{ dir: string; db: Database; cursor: string | null }> {
    const dir = tempRoot();
    const db = createMemoryIndexDb();
    const first = await runSync(db, [root(dir)], null);
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    // Deleting a file makes the next tick WANT to prune: if it does, `gone.ts` disappears.
    unlinkSync(join(dir, "gone.ts"));
    return { dir, db, cursor: first.cursor };
  }

  test("a missing root keeps every item", async () => {
    const { dir, db, cursor } = await seeded();
    rmSync(dir, { recursive: true, force: true });
    const r = await runSync(db, [root(dir)], cursor);
    expect(r.deleted).toBe(0);
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    db.close();
  });

  test("a root that is a file, not a directory, keeps every item", async () => {
    const { dir, db, cursor } = await seeded();
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "not a directory");
    await runSync(db, [root(dir)], cursor);
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    rmSync(dir, { force: true });
    db.close();
  });

  test("an unreadable directory keeps every item", async () => {
    const { db, dir, cursor } = await seeded();
    const r = await runSync(db, [root(dir)], cursor, failingReaders("readdir", "/sub"));
    expect(r.deleted).toBe(0);
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    db.close();
  });

  test("an unreadable root directory keeps every item", async () => {
    const { db, dir, cursor } = await seeded();
    const tail = dir.replaceAll("\\", "/").split("/").at(-1) ?? "";
    await runSync(db, [root(dir)], cursor, failingReaders("readdir", `/${tail}`));
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    db.close();
  });

  test("an unreadable file keeps every item, and is retried next tick", async () => {
    const { db, dir, cursor } = await seeded();
    writeFileSync(join(dir, "keep.ts"), `import z from "new-dep";\n`);
    touchLater(join(dir, "keep.ts"));
    const failed = await runSync(db, [root(dir)], cursor, failingReaders("readText", "/keep.ts"));
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    // Nothing was recorded for the failed file, so a healthy tick reads it and then prunes.
    await runSync(db, [root(dir)], failed.cursor);
    expect(importFiles(db)).toEqual(["keep.ts", "sub/deep.py"]);
    const meta = db
      .query("SELECT metadata FROM item WHERE type = 'code_import' AND title = 'keep.ts'")
      .get() as { metadata: string };
    expect((JSON.parse(meta.metadata) as { modules: string[] }).modules).toEqual(["new-dep"]);
    db.close();
  });

  test("a file emptied of imports during an incomplete tick loses its item on the next complete one", async () => {
    const { db, dir, cursor } = await seeded();
    writeFileSync(join(dir, "keep.ts"), "export const none = 1;\n");
    touchLater(join(dir, "keep.ts"));
    const failed = await runSync(db, [root(dir)], cursor, failingReaders("readdir", "/sub"));
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    // Had the emptied file's mtime been recorded, the next tick would carry it (and its stale item).
    await runSync(db, [root(dir)], failed.cursor);
    expect(importFiles(db)).toEqual(["sub/deep.py"]);
    db.close();
  });

  test("a file whose stat fails keeps every item", async () => {
    const { db, dir, cursor } = await seeded();
    await runSync(db, [root(dir)], cursor, failingReaders("mtimeMs", "/deep.py"));
    expect(importFiles(db)).toEqual(["gone.ts", "keep.ts", "sub/deep.py"]);
    db.close();
  });
});

describe("the keep-set guard", () => {
  test("a keep set past the capability's guard skips the prune and un-records emptied files", () => {
    const db = createMemoryIndexDb();
    const run = createImportRun({});
    for (let i = 0; i <= REPLACE_ITEM_SET_MAX_KEEP; i += 1)
      run.keep.push(`imp:rk:f${String(i)}.ts`);
    run.next["rk"] = { "empty.ts": 1, "full.ts": 2 };
    run.emptied.push(["rk", "empty.ts"], ["gone-root", "x.ts"]);
    const deleted = finishImportRun(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), run);
    expect(deleted).toBe(0);
    expect(run.next).toEqual({ rk: { "full.ts": 2 } });
    db.close();
  });
});

describe("roots never prune each other", () => {
  test("two roots in one tick keep each other's items", async () => {
    const a = tempRoot();
    const b = tempRoot();
    const db = createMemoryIndexDb();
    const first = await runSync(db, [root(a), root(b)], null);
    const second = await runSync(db, [root(a), root(b)], first.cursor);
    expect(second.deleted).toBe(0);
    const n = db.query("SELECT COUNT(*) AS c FROM item WHERE type = 'code_import'").get() as {
      c: number;
    };
    expect(n.c).toBe(6);
    db.close();
  });

  test("a codeIndex-off root beside a codeIndex-on root never prunes the latter; turning it off removes its own", async () => {
    const on = tempRoot();
    const off = tempRoot();
    const db = createMemoryIndexDb();
    const first = await runSync(db, [root(on), root(off)], null);
    const second = await runSync(db, [root(on), root(off, false)], first.cursor);
    expect(second.deleted).toBe(3);
    const rows = db.query("SELECT metadata FROM item WHERE type = 'code_import'").all() as {
      metadata: string;
    }[];
    const roots = new Set(
      rows.map((r) => (JSON.parse(r.metadata) as { repoRoot: string }).repoRoot),
    );
    expect([...roots]).toEqual([on]);
    expect(rows).toHaveLength(3);
    db.close();
  });
});
