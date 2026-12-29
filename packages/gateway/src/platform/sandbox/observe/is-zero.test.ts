import { expect, test } from "bun:test";
import { isZero } from "./is-zero.ts";

test("only the named bytes count, and a missing one is not 0", () => {
  const buf = Buffer.from([1, 0, 0, 2]);
  expect(isZero(buf, 1, 2)).toBe(true);
  expect(isZero(buf, 0, 2)).toBe(false);
  expect(isZero(buf, 1, 3)).toBe(false);
  expect(isZero(Buffer.from([0]), 0, 2)).toBe(false);
});
