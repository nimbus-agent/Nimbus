import { describe, expect, test } from "bun:test";

import { iterateSourceFiles } from "../lib.ts";
import type { FileEntry } from "./_shared.ts";
import { checkRepoFileConfinement } from "./repo-file.ts";

const SRC = "packages/gateway/src/";
const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const STORE = `${SRC}servicecatalog/repo-file-store.ts`;
const CAPS = `${SRC}sync/repo-file-capabilities.ts`;
const GOOD: FileEntry[] = [
  file(
    STORE,
    'export function recordRepoFiles() { dbRun(db, "DELETE FROM repo_file WHERE repo_urn = ?"); dbRun(db, "INSERT INTO repo_file (a) VALUES (1)"); }\nexport function pruneRepoFilesExcept() {}\n',
  ),
  file(
    `${SRC}index/repo-file-v111-sql.ts`,
    'export const X = ["CREATE TABLE IF NOT EXISTS repo_file (a)"];\n',
  ),
  file(CAPS, "recordRepoFiles(db, u, r); pruneRepoFilesExcept(db, k);\n"),
  file(`${SRC}servicecatalog/catalog-read.ts`, 'const q = "SELECT * FROM repo_file";\n'),
  file(
    `${SRC}servicecatalog/repo-file-store.test.ts`,
    'db.run("DELETE FROM repo_file"); recordRepoFiles();\n',
  ),
];
const withBad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

describe("repo_file is written only by its store (Phase 8 S1b, V111)", () => {
  test("the good set is clean", () => {
    expect(checkRepoFileConfinement(GOOD)).toEqual([]);
  });

  for (const [name, sql] of [
    ["INSERT", 'dbRun(db, "INSERT INTO repo_file (a) VALUES (1)")'],
    ["DELETE", 'dbRun(db, "DELETE FROM repo_file")'],
    ["UPDATE", 'dbRun(db, "UPDATE repo_file SET status = 1")'],
    ["REPLACE INTO", 'dbRun(db, "REPLACE INTO repo_file (a) VALUES (1)")'],
    ["DROP", 'dbRun(db, "DROP TABLE repo_file")'],
  ] as const) {
    test(`${name} outside the store is refused`, () => {
      const v = checkRepoFileConfinement(withBad(`${SRC}connectors/github-sync.ts`, sql));
      expect(v.map((x) => x.rule)).toEqual(["repo-file-confined"]);
    });
  }

  test("a mutator named outside the store and the capability binding is refused", () => {
    for (const call of [
      "recordRepoFiles(db, u, r);",
      "pruneRepoFilesExcept(db, k);",
      "deleteRepoFilesForProvider(db, s);",
    ]) {
      const v = checkRepoFileConfinement(withBad(`${SRC}connectors/gitlab-sync.ts`, call));
      expect(v).toHaveLength(1);
    }
  });

  test("the real repository satisfies the rule, and the scan sees the store", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkRepoFileConfinement(files)).toEqual([]);
    expect(files.some((f) => f.relPath === STORE)).toBe(true);
  });
});
