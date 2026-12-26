import { expect, test } from "bun:test";
import { join } from "node:path";

import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { extractExportedSymbols } from "./filesystem-v2-code-files.ts";
import { scanCodeSymbols } from "./filesystem-v2-code-symbols.ts";
import {
  createImportRun,
  extractPythonImports,
  type ImportFsReaders,
  syncFilesystemImportsForRoot,
} from "./filesystem-v2-imports.ts";

const ROOT = join("repo");

/** A flat root with these files, whose sub-folders throw when they are opened. */
function readers(files: readonly string[], unreadable: readonly string[] = []): ImportFsReaders {
  const entry = (name: string, dir: boolean) => ({
    name,
    isDirectory: () => dir,
    isFile: () => !dir,
  });
  return {
    readdir: (dir) => {
      if (dir !== ROOT) throw new Error("EACCES");
      return [...files.map((f) => entry(f, false)), ...unreadable.map((d) => entry(d, true))];
    },
    mtimeMs: () => 1,
    readText: () => "import requests\n",
  };
}

async function runImports(fs: ImportFsReaders, maxFiles: number) {
  const db = createMemoryIndexDb();
  const base = syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem");
  const warned: unknown[] = [];
  const logger = Object.create(base.logger) as typeof base.logger;
  logger.warn = ((first: unknown) => void warned.push(first)) as typeof logger.warn;
  const run = createImportRun({}, fs);
  const done = syncFilesystemImportsForRoot(
    { ...base, logger },
    run,
    { path: ROOT, exclude: [], rk: "rk", maxFiles },
    1,
  );
  let otherWorkRan = false;
  setTimeout(() => {
    otherWorkRan = true;
  }, 0);
  const { upserted } = await done;
  db.close();
  return { upserted, warned, otherWorkRan, failed: run.roots.get("rk")?.failed };
}

const FILES = Array.from({ length: 60 }, (_, i) => `f${String(i)}.py`);

test("the import pass lets other work run between files", async () => {
  const r = await runImports(readers(FILES), 100);
  expect(r).toEqual({ upserted: 60, warned: [], otherWorkRan: true, failed: false });
});

test("the import pass says when a root has more files than the limit, and only then", async () => {
  expect((await runImports(readers(FILES), 60)).warned).toEqual([]);
  const over = await runImports(readers(FILES), 59);
  expect(over.upserted).toBe(59);
  expect(over.warned).toEqual([{ maxFiles: 59 }]);
});

test("an unreadable cache or package folder is not opened, so the walk stays complete", async () => {
  const skipped = await runImports(readers(["a.py"], ["__pycache__", "site-packages"]), 10);
  expect(skipped.failed).toBe(false);
  expect((await runImports(readers(["a.py"], ["src"]), 10)).failed).toBe(true);
});

test("a name cut in two by the read cap is not stored", () => {
  const upTo = (tail: string, line: string): string =>
    `${`${"#".repeat(99)}\n`.repeat(2_560).slice(0, 256_000 - tail.length - 1)}\n${line}`;
  const python = upTo("def half", "def half_name(): ...\n");
  expect(python.slice(0, 256_000).endsWith("def half")).toBe(true);
  expect(scanCodeSymbols(python, "a.py")).toEqual([]);
  expect(extractPythonImports(upTo("import requ", "import requests\n"))).toEqual([]);
  expect(
    extractExportedSymbols(upTo("export const ha", "export const half = 1;\n"), "a.ts"),
  ).toEqual([]);
});
