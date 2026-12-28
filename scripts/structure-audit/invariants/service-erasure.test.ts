// Static rule `service-erasure` (D24 extension): one list erases what the index holds about a service.
import { describe, expect, test } from "bun:test";
import { iterateSourceFiles } from "../lib.ts";
import type { FileEntry } from "./_shared.ts";
import { checkServiceErasure } from "./service-erasure.ts";

const G = "packages/gateway/src/";
const file = (path: string, contents: string): FileEntry => ({ relPath: G + path, contents });
const clean = [
  file("index/local-index.ts", "eraseServiceRows(this.db, serviceId);"),
  file("commands/data-delete.ts", "eraseServiceRows(db, service);"),
  file("index/service-erasure.ts", "deleteAllItemsForService(db, service);"),
  file("index/item-store.ts", "export function deleteAllItemsForService() {}"),
];
const without = (path: string): FileEntry[] => clean.filter((f) => f.relPath !== G + path);
const found = (files: readonly FileEntry[]): string[] =>
  checkServiceErasure(files).map((v) => `${v.rule} ${v.file.slice(G.length)}`);

describe("service-erasure", () => {
  test("a clean tree has nothing to report", () => {
    expect(found(clean)).toEqual([]);
  });

  test.each(["index/local-index.ts", "commands/data-delete.ts", "index/service-erasure.ts"])(
    "%s no longer calling the list is caught, in a comment too",
    (path) => {
      expect(found(without(path))).toEqual([`service-erasure ${path}`]);
      const commented = file(path, "// eraseServiceRows( deleteAllItemsForService(");
      expect(found([...without(path), commented])).toEqual([`service-erasure ${path}`]);
    },
  );

  test("deleting a service's items beside the list is caught; a test may", () => {
    const call = "deleteAllItemsForService(db, id);";
    expect(found([...clean, file("ipc/x.ts", call)])).toEqual(["service-erasure ipc/x.ts"]);
    expect(found([...clean, file("ipc/x.test.ts", call)])).toEqual([]);
  });

  test.each([
    'dbRun(db, "DELETE FROM item WHERE service = ?", [id]);',
    "dbRun(db, `DELETE FROM item\n  WHERE service IN (?, ?)`, ids);",
    'dbRun(db, \'delete from "item" where "service" = ?\', [id]);',
  ])("a statement of its own is caught: %s", (statement) => {
    expect(found([...clean, file("ipc/x.ts", statement)])).toEqual(["service-erasure ipc/x.ts"]);
    expect(found([...clean, file("ipc/x.test.ts", statement)])).toEqual([]);
    const inTheStore = [...without("index/item-store.ts"), file("index/item-store.ts", statement)];
    expect(found(inTheStore)).toEqual([]);
  });

  test("deleting one item by its id is not a service's erasure", () => {
    const one = 'dbRun(db, "DELETE FROM item WHERE id = ?", [id]);';
    expect(found([...clean, file("glossary/x.ts", one)])).toEqual([]);
  });

  test("the real files pass", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkServiceErasure(files)).toEqual([]);
  });
});
