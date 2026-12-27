import { describe, expect, test } from "bun:test";
import { checkWriteTransactions } from "./write-transactions.ts";

const FILE = "packages/gateway/src/engine/new-store.ts";
const lines = (contents: string, relPath = FILE): number[] =>
  checkWriteTransactions([{ relPath, contents }]).map((v) => v.line);

describe("write-transactions", () => {
  test("refuses a transaction opened on the handle, however it is written", () => {
    expect(lines("db.transaction(() => {})();")).toEqual([1]);
    expect(lines("const tx = this.db.transaction((n: number) => n);\ntx(1);")).toEqual([1]);
    expect(lines("deps.db.transaction(run).immediate();")).toEqual([1]);
    expect(lines("const x = db\n  .transaction(() => 1)();")).toEqual([2]);
    expect(lines("db.transaction<[number]>((n) => n);")).toEqual([1]);
  });

  test("passes the two helpers, a comment, their own file, a test file and another package", () => {
    expect(lines("dbTransaction(db, () => {});\ndbDeferredTransaction(db, () => 1);")).toEqual([]);
    expect(lines("// db.transaction(() => {})\n")).toEqual([]);
    const open = "db.transaction(() => {})();";
    expect(lines(open, "packages/gateway/src/db/write.ts")).toEqual([]);
    expect(lines(open, "packages/gateway/src/engine/x.test.ts")).toEqual([]);
    expect(lines(open, "packages/gateway/src/testing/x.ts")).toEqual([]);
    expect(lines(open, "packages/cli/src/x.ts")).toEqual([]);
  });
});
