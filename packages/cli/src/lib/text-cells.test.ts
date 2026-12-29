import { expect, test } from "bun:test";
import { cell, listOrNone, padRight } from "./text-cells.ts";

test("cell cuts, padRight does not", () => {
  expect(["ab", "abc", "abcd"].map((s) => cell(s, 3))).toEqual(["ab ", "abc", "ab…"]);
  expect(["ab", "abcd"].map((s) => padRight(s, 3))).toEqual(["ab ", "abcd"]);
});

test("listOrNone", () => {
  expect([[], ["a"], ["a", "b"]].map(listOrNone)).toEqual(["none", "a", "a, b"]);
});
