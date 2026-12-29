import { expect, test } from "bun:test";
import { sameItems } from "./same-items.ts";

test("length, order and every item", () => {
  expect(sameItems(["a", "b"], ["a", "b"])).toBe(true);
  expect(sameItems([], [])).toBe(true);
  expect(sameItems(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
  expect(sameItems(["a", "b"], ["b", "a"])).toBe(false);
  expect(sameItems(["a"], ["a", "b"])).toBe(false);
});
