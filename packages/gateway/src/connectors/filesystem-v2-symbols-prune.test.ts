import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { listCodeFiles } from "./filesystem-v2-code-files.ts";
import { syncFilesystemCodeSymbolsForRoot } from "./filesystem-v2-symbols.ts";
import { createFilesystemV2Syncable } from "./filesystem-v2-sync.ts";

function root(dir: string, exclude: string[] = ["node_modules", ".git"]) {
  return {
    path: dir,
    gitAware: false,
    codeIndex: true,
    dependencyGraph: false,
    mediaIndex: false,
    exclude,
  };
}

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmDirWithRetry(dir);
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-symprune-"));
  made.push(dir);
  writeFileSync(join(dir, "keep.ts"), "export function keepMe() {}\n");
  writeFileSync(join(dir, "gone.ts"), "export function goneSoon() {}\n");
  mkdirSync(join(dir, "gen"));
  writeFileSync(join(dir, "gen", "out.ts"), "export const generated = 1;\n");
  return dir;
}

type SymbolRow = { externalId: string; name: string; file: string };

function symbols(db: Database): SymbolRow[] {
  const rows = db
    .query(
      "SELECT external_id, metadata FROM item WHERE service = 'filesystem' AND type = 'code_symbol' ORDER BY external_id",
    )
    .all() as { external_id: string; metadata: string }[];
  return rows.map((r) => {
    const m = JSON.parse(r.metadata) as { name: string; file: string };
    return { externalId: r.external_id, name: m.name, file: m.file };
  });
}

function names(db: Database): string[] {
  return symbols(db)
    .map((s) => s.name)
    .sort();
}

/** Bumps a file's mtime to a fixed later instant, so the mtime gate always sees a change. */
function touchLater(path: string): void {
  const later = new Date(Date.now() + 60_000);
  utimesSync(path, later, later);
}

async function runSync(
  db: Database,
  roots: ReturnType<typeof root>[],
  cursor: string | null,
): Promise<{ cursor: string | null; deleted: number }> {
  const sync = createFilesystemV2Syncable({ roots });
  const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), cursor);
  return { cursor: r.cursor, deleted: r.itemsDeleted };
}

describe("filesystem v2 prunes stale code_symbol rows", () => {
  test("a deleted file's symbols go after the next complete walk; an unchanged file keeps its own", async () => {
    const db = createMemoryIndexDb();
    const dir = tempRoot();
    const first = await runSync(db, [root(dir)], null);
    expect(names(db)).toEqual(["generated", "goneSoon", "keepMe"]);
    unlinkSync(join(dir, "gone.ts"));
    const second = await runSync(db, [root(dir)], first.cursor);
    // keep.ts and gen/out.ts are skipped by the mtime gate, so only the deleted file's row goes.
    expect(names(db)).toEqual(["generated", "keepMe"]);
    expect(second.deleted).toBe(1);
  });

  test("a re-read file keeps exactly what it exports now: a renamed export replaces the old row", async () => {
    const db = createMemoryIndexDb();
    const dir = tempRoot();
    const first = await runSync(db, [root(dir)], null);
    writeFileSync(join(dir, "keep.ts"), "export function renamed() {}\n");
    touchLater(join(dir, "keep.ts"));
    const second = await runSync(db, [root(dir)], first.cursor);
    expect(names(db)).toEqual(["generated", "goneSoon", "renamed"]);
    expect(second.deleted).toBe(1);
  });

  test("a file that now exports nothing loses its rows but stays walked", async () => {
    const db = createMemoryIndexDb();
    const dir = tempRoot();
    const first = await runSync(db, [root(dir)], null);
    writeFileSync(join(dir, "keep.ts"), "const local = 1;\n");
    touchLater(join(dir, "keep.ts"));
    await runSync(db, [root(dir)], first.cursor);
    expect(names(db)).toEqual(["generated", "goneSoon"]);
  });

  test("a directory newly excluded drops out, like a deleted file", async () => {
    const db = createMemoryIndexDb();
    const dir = tempRoot();
    const first = await runSync(db, [root(dir)], null);
    await runSync(db, [root(dir, ["node_modules", ".git", "gen"])], first.cursor);
    expect(names(db)).toEqual(["goneSoon", "keepMe"]);
  });

  test("a removed directory, such as a deleted git worktree, drops out with everything in it", async () => {
    const db = createMemoryIndexDb();
    const dir = tempRoot();
    const wt = join(dir, ".claude", "worktrees", "topic");
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, ".git"), "gitdir: /elsewhere/.git/worktrees/topic\n");
    writeFileSync(join(wt, "src", "copy.ts"), "export function copyInWorktree() {}\n");
    const first = await runSync(db, [root(dir)], null);
    expect(names(db)).toEqual(["copyInWorktree", "generated", "goneSoon", "keepMe"]);
    rmDirWithRetry(join(dir, ".claude"));
    const second = await runSync(db, [root(dir)], first.cursor);
    expect(names(db)).toEqual(["generated", "goneSoon", "keepMe"]);
    expect(second.deleted).toBe(1);
  });

  test("the prune is per root: deleting a file in one root leaves the other root's rows", async () => {
    const db = createMemoryIndexDb();
    const a = tempRoot();
    const b = tempRoot();
    const first = await runSync(db, [root(a), root(b)], null);
    expect(symbols(db)).toHaveLength(6);
    unlinkSync(join(a, "gone.ts"));
    await runSync(db, [root(a), root(b)], first.cursor);
    const left = symbols(db);
    expect(left).toHaveLength(5);
    expect(left.filter((s) => s.name === "goneSoon")).toHaveLength(1);
  });

  test("a root dropped from config is not walked, so it loses nothing", async () => {
    const db = createMemoryIndexDb();
    const a = tempRoot();
    const b = tempRoot();
    const first = await runSync(db, [root(a), root(b)], null);
    unlinkSync(join(b, "gone.ts"));
    await runSync(db, [root(a)], first.cursor);
    expect(symbols(db)).toHaveLength(6);
  });
});

describe("an incomplete code walk deletes nothing", () => {
  test("listCodeFiles reports a directory it could not read", () => {
    const walk = { complete: true };
    expect(listCodeFiles(join(tmpdir(), "nimbus-fsv2-no-such-dir-xyz"), [], 120, walk)).toEqual([]);
    expect(walk.complete).toBe(false);
    const ok = { complete: true };
    listCodeFiles(tempRoot(), [], 120, ok);
    expect(ok.complete).toBe(true);
  });

  test("a root whose listing failed keeps every row it had", async () => {
    const db = createMemoryIndexDb();
    const dir = tempRoot();
    await runSync(db, [root(dir)], null);
    const before = symbols(db);
    // The root key of the indexed root: `sym:<rootKey>:<file>:…`.
    const rk = before[0]?.externalId.split(":")[1] ?? "";
    expect(rk).not.toBe("");
    const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
    const r = await syncFilesystemCodeSymbolsForRoot(
      ctx,
      {
        path: join(dir, "unreadable-root"),
        exclude: [],
        rk,
        gitAware: false,
        blame: async () => {},
      },
      Date.now(),
      {},
      { "keep.ts": 1, "gone.ts": 1 },
    );
    expect(r.deleted).toBe(0);
    expect(r.counts).toEqual({ "keep.ts": 1, "gone.ts": 1 });
    expect(symbols(db)).toEqual(before);
  });
});
