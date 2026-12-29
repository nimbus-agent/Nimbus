import { expect, test } from "bun:test";
import { headRefOf } from "./head-ref.ts";

test("a pull request without a readable head has no branch", () => {
  expect(headRefOf({ head: { ref: "fix/a" } })).toBe("fix/a");
  for (const pr of [{}, { head: null }, { head: { ref: 1 } }])
    expect(headRefOf(pr)).toBeUndefined();
});
