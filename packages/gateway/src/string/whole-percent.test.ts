import { expect, test } from "bun:test";
import { wholePercent } from "./whole-percent.ts";

test("rounded to a whole percent", () => {
  expect([0, 0.424, 0.425, 1].map(wholePercent)).toEqual(["0%", "42%", "43%", "100%"]);
});
