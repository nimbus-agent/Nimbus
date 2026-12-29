import { expect, test } from "bun:test";
import { rowsByColumn } from "./sql-rows.ts";

test("by name, in the caller's columns", () => {
  expect(rowsByColumn([["1", null, "x"]], ["a", "b", "c"], ["c", "b"])).toEqual([
    { c: "x", b: null },
  ]);
  expect(rowsByColumn([], ["a"], ["a"])).toEqual([]);
});

test("one row that cannot be read spoils the answer", () => {
  for (const bad of ["1", ["1"], ["1", 2]]) {
    expect(rowsByColumn([["1", "2"], bad], ["a", "b"], ["b"])).toBeNull();
  }
});
