import { expect, test } from "bun:test";
import { inputLine, oneCleanLine } from "./captures-format.ts";

test("oneCleanLine: one line, without what could drive the terminal", () => {
  expect(oneCleanLine("  a\u001b[2K\n\tb \u202e c ")).toBe("a[2Kb c");
});

test("inputLine: every key with its value, a nested one as JSON", () => {
  expect(inputLine({ id: "x\ny", n: 2, o: { a: 1 } })).toBe('id=xy n=2 o={"a":1}');
  for (const v of [null, undefined, "a"]) expect(inputLine(v)).toBe("");
});
