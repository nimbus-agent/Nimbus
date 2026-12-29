import { expect, test } from "bun:test";
import { stripTomlComment } from "./strip-toml-comment.ts";

test("everything from the first # is gone", () => {
  expect(stripTomlComment("a = 1 # one # two")).toBe("a = 1 ");
  expect(stripTomlComment("a = 1")).toBe("a = 1");
  expect(stripTomlComment("# only")).toBe("");
});
