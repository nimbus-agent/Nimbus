import { expect, test } from "bun:test";
import { scalarText } from "./scalar-text.ts";

test("scalars as text, nothing for the rest", () => {
  expect(["a", "", 0, 1.5, false].map(scalarText)).toEqual(["a", "", "0", "1.5", "false"]);
  for (const v of [null, undefined, {}, ["a"], 1n]) expect(scalarText(v)).toBeUndefined();
});
