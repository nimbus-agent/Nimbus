import { expect, test } from "bun:test";
import { positiveIntegerOrNull } from "./json-values.ts";

test("a positive whole number is itself, everything else is null", () => {
  expect([1, 2 ** 31].map(positiveIntegerOrNull)).toEqual([1, 2 ** 31]);
  const others = [-1, 0, 1.5, 2 ** 53, "1", Number.NaN, Infinity, true, null, undefined, {}, [1]];
  expect(others.filter((v) => positiveIntegerOrNull(v) !== null)).toEqual([]);
});
