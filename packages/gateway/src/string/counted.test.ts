import { expect, test } from "bun:test";
import { counted } from "./counted.ts";

test("only exactly one is singular", () => {
  expect([0, 1, 2].map((n) => counted(n, "file"))).toEqual(["0 files", "1 file", "2 files"]);
});
