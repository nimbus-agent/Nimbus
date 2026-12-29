import { expect, test } from "bun:test";
import { hasOnlyKeys, isObject } from "./is-object.ts";

test("null and arrays are no objects", () => {
  expect(isObject({})).toBe(true);
  for (const v of [null, [], "a", 1, undefined]) expect(isObject(v)).toBe(false);
});

test("one key too many is found", () => {
  expect(hasOnlyKeys({ a: 1 }, ["a", "b"])).toBe(true);
  expect(hasOnlyKeys({ a: 1, c: undefined }, ["a", "b"])).toBe(false);
});
