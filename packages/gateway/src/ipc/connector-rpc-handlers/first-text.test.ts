import { expect, test } from "bun:test";
import { firstText } from "./first-text.ts";

test("the first key with a text wins, trimmed", () => {
  const params = { a: "  ", b: 7, c: " x ", d: "y" };
  expect(firstText(params, "a", "b", "c", "d")).toBe("x");
  expect(firstText(params, "a", "b")).toBe("");
  expect(firstText(undefined, "a")).toBe("");
});
