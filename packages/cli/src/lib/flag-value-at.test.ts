import { expect, test } from "bun:test";
import { flagValueAt } from "./flag-parsing.ts";

test("another flag is no value, a negative number is one", () => {
  const args = ["--limit", "-5", "--service", "--json"];
  expect(flagValueAt(args, 0)).toBe("-5");
  expect(flagValueAt(args, 2)).toBeUndefined();
  expect(flagValueAt(args, 3)).toBeUndefined();
});
