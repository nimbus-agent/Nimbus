import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initGitRepo } from "../../test/helpers/git-repo.ts";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { resolveWhySubject } from "../agents/_lib/why-subject.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { type CodeWalkStatus, inNameOrder, listCodeFiles } from "./filesystem-v2-code-files.ts";
import { type CodeMtimeMap, syncFilesystemCodeSymbolsForRoot } from "./filesystem-v2-symbols.ts";
import { createFilesystemV2Syncable } from "./filesystem-v2-sync.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmDirWithRetry(dir);
});

function tempRoot(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fsv2-budget-"));
  made.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

type Db = ReturnType<typeof createMemoryIndexDb>;

function names(db: Db): string[] {
  const rows = db
    .query("SELECT json_extract(metadata, '$.name') AS n FROM item WHERE type = 'code_symbol'")
    .all() as { n: string }[];
  return rows.map((r) => r.n).sort();
}

const five = (body: (i: number) => string): Record<string, string> =>
  Object.fromEntries([0, 1, 2, 3, 4].map((i) => [`f${String(i)}.py`, body(i)]));

/** What the cursor carries from one run to the next. */
type Previous = { mtimes: CodeMtimeMap; counts: Record<string, number> };
const NOTHING: Previous = { mtimes: {}, counts: {} };

describe("the per-run blame limit", () => {
  function runner(db: Db, dir: string, rk: string) {
    const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
    return async (prev: Previous, blameBudget: { left: number }) => {
      const blamed: string[] = [];
      const blame = async (rel: string): Promise<void> => {
        blamed.push(rel);
      };
      const target = { path: dir, exclude: [], rk, gitAware: true, blame, blameBudget };
      const r = await syncFilesystemCodeSymbolsForRoot(
        ctx,
        target,
        Date.now(),
        prev.mtimes,
        prev.counts,
      );
      return { ...r, blamed };
    };
  }

  test("finishes over several runs and never deletes a row it did not reach", async () => {
    const dir = tempRoot(five((i) => `def old${String(i)}(): ...\n`));
    const db = createMemoryIndexDb();
    const run = runner(db, dir, "rk");
    const first = await run(NOTHING, { left: 2 });
    expect(first.blamed).toEqual(["f0.py", "f1.py"]);
    const second = await run(first, { left: 2 });
    const third = await run(second, { left: 2 });
    expect(names(db)).toEqual(["old0", "old1", "old2", "old3", "old4"]);
    expect(third.blamed).toEqual(["f4.py"]);

    // Every file edited: those the next run does not reach keep their old rows.
    const later = new Date(Date.now() + 60_000);
    for (let i = 0; i < 5; i += 1) {
      const path = join(dir, `f${String(i)}.py`);
      writeFileSync(path, `def new${String(i)}(): ...\n`);
      utimesSync(path, later, later);
    }
    const edited = await run(third, { left: 2 });
    expect(edited.deleted).toBe(2);
    // `status` reads the counts: a file left for later still has its rows, so it still counts.
    expect(edited.counts).toEqual({ "f0.py": 1, "f1.py": 1, "f2.py": 1, "f3.py": 1, "f4.py": 1 });
    expect(names(db)).toEqual(["new0", "new1", "old2", "old3", "old4"]);
    db.close();
  });

  test("a file that declares nothing does not count", async () => {
    const dir = tempRoot({ ...five(() => "x = 1\n"), "z.py": "def reached(): ...\n" });
    const db = createMemoryIndexDb();
    await runner(db, dir, "rk")(NOTHING, { left: 1 });
    expect(names(db)).toEqual(["reached"]);
    db.close();
  });

  test("files that cannot be read do not count, however many there are", async () => {
    const dir = tempRoot({
      ...five((i) => `def f${String(i)}(): ...\n`),
      "z.py": "def z(): ...\n",
    });
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
    // Listed by the walk, then gone before their read: blaming f0 deletes f1 to f4.
    const blame = async (rel: string): Promise<void> => {
      if (rel !== "f0.py") return;
      for (const i of [1, 2, 3, 4]) unlinkSync(join(dir, `f${String(i)}.py`));
    };
    const target = { path: dir, exclude: [], rk: "rk", gitAware: true, blame };
    const r = await syncFilesystemCodeSymbolsForRoot(
      ctx,
      { ...target, blameBudget: { left: 2 } },
      Date.now(),
      {},
    );
    expect(names(db)).toEqual(["f0", "z"]);
    expect(Object.keys(r.mtimes)).toEqual(["f0.py", "z.py"]);
    db.close();
  });

  test("a sync gives its two git roots one limit between them", async () => {
    const roots = ["a", "b"].map((n) => {
      const path = tempRoot(five((i) => `def ${n}${String(i)}(): ...\n`));
      initGitRepo(path);
      return {
        path,
        gitAware: false,
        codeIndex: true,
        dependencyGraph: false,
        mediaIndex: false,
        exclude: [".git"],
      };
    });
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
    const sync = createFilesystemV2Syncable({ roots, blameFilesPerRun: 7 });
    const first = await sync.sync(ctx, null);
    expect(names(db)).toEqual(["a0", "a1", "a2", "a3", "a4", "b0", "b1"]);
    await sync.sync(ctx, first.cursor);
    expect(names(db)).toHaveLength(10);
    db.close();
  });

  test("two roots share one budget object", async () => {
    const db = createMemoryIndexDb();
    const budget = { left: 7 };
    const a = tempRoot(five((i) => `def a${String(i)}(): ...\n`));
    const b = tempRoot(five((i) => `def b${String(i)}(): ...\n`));
    await runner(db, a, "ra")(NOTHING, budget);
    const second = await runner(db, b, "rb")(NOTHING, budget);
    expect(second.blamed).toEqual(["f0.py", "f1.py"]);
    expect(budget.left).toBe(0);
    db.close();
  });
});

describe("the code walk", () => {
  test("a folder's entries are walked in name order, whatever order the system lists them in", () => {
    const listed = ["f2.py", "a", "f10.py", "B.py", "f1.py"].map((name) => ({ name }));
    expect(inNameOrder(listed).map((e) => e.name)).toEqual([
      "B.py",
      "a",
      "f1.py",
      "f10.py",
      "f2.py",
    ]);
  });

  test("installed and vendored code is skipped even with an empty exclude; the import pass agrees", async () => {
    const code = "import requests\ndef f(): ...\n";
    const dir = tempRoot({
      "app/main.py": code,
      "vendor/own.py": code,
      "app/__pycache__/x.py": code,
      "lib/site-packages/x.py": code,
      "env/pyvenv.cfg": "",
      "env/x.py": code,
      "go/vendor/modules.txt": "",
      "go/vendor/x.go": "package x\n",
      "go/vendor/x.py": code,
    });
    const db = createMemoryIndexDb();
    const root = {
      path: dir,
      gitAware: false,
      codeIndex: true,
      dependencyGraph: false,
      mediaIndex: false,
      exclude: [],
    };
    const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
    await createFilesystemV2Syncable({ roots: [root] }).sync(ctx, null);
    for (const type of ["code_symbol", "code_import"]) {
      const rows = db
        .query("SELECT json_extract(metadata, '$.file') AS f FROM item WHERE type = ? ORDER BY f")
        .all(type) as { f: string }[];
      expect(rows.map((r) => r.f)).toEqual(["app/main.py", "vendor/own.py"]);
    }
    db.close();
  });

  test("a root whose own folder looks like a virtual environment is still read", () => {
    const dir = tempRoot({ "pyvenv.cfg": "", "a.py": "" });
    expect(listCodeFiles(dir, [], 10)).toEqual([join(dir, "a.py")]);
  });

  test("capped is set only when one more code file exists", () => {
    const dir = tempRoot({ "a.py": "", "b.go": "", "c.txt": "" });
    const exact: CodeWalkStatus = { complete: true };
    expect(listCodeFiles(dir, [], 2, exact)).toHaveLength(2);
    expect(exact.capped).toBeUndefined();
    const over: CodeWalkStatus = { complete: true };
    expect(listCodeFiles(dir, [], 1, over)).toHaveLength(1);
    expect(over.capped).toBe(true);
  });
});

test("Python and Go names reach `why` at the declaration's line, and leave with their file", async () => {
  const dir = tempRoot({
    "a.py": "# Loads it.\n@cache\ndef load_it(): ...\n",
    "b.go":
      'package b\n\nimport "fmt"\n\n// Get reads.\nfunc (c *Client) Get() {}\n\nfunc GetAll() {}\n',
  });
  const root = {
    path: dir,
    gitAware: false,
    codeIndex: true,
    dependencyGraph: false,
    mediaIndex: false,
    exclude: [],
  };
  const db = createMemoryIndexDb();
  const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
  const sync = createFilesystemV2Syncable({ roots: [root] });
  const first = await sync.sync(ctx, null);
  const why = (ref: string) => resolveWhySubject(db, [root], { ref }, () => false);
  expect(why("load_it")).toMatchObject({ filePath: "a.py", lineNo: 3, symbol: "load_it" });
  // The method's own name beats the longer name that only contains it.
  expect(why("Get")).toMatchObject({ filePath: "b.go", lineNo: 6, symbol: "Client.Get" });
  expect(why("GetAll")).toMatchObject({ lineNo: 8, symbol: "GetAll" });
  // Go files are not import files: the JS patterns would read `import "fmt"` as an npm package.
  expect(db.query("SELECT 1 FROM item WHERE type = 'code_import'").get()).toBeNull();
  unlinkSync(join(dir, "a.py"));
  await sync.sync(ctx, first.cursor);
  expect(names(db)).toEqual(["Client.Get", "GetAll"]);
  db.close();
});
