import { expect, test } from "bun:test";
import { clampedInt } from "./clamped-int.ts";

test("rounds down and stays within the bounds", () => {
  expect([0, 3.9, 99].map((v) => clampedInt(v, 1, 10, 5))).toEqual([1, 3, 10]);
});

test("anything but a finite number takes the fallback", () => {
  for (const v of [undefined, null, "3", Number.NaN, Infinity]) {
    expect(clampedInt(v, 1, 10, 5)).toBe(5);
  }
});
