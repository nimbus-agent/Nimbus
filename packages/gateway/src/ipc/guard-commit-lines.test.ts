import { expect, test } from "bun:test";
import { blocksOf, lineAt } from "./guard-commit-lines.ts";

test("consecutive lines of one file join; a gap or another file starts a new block", () => {
  const blocks = blocksOf([
    { file: "a", line: 4, text: "one" },
    { file: "a", line: 5, text: "" },
    { file: "a", line: 6, text: "three" },
    { file: "a", line: 9, text: "far" },
    { file: "b", line: 10, text: "other" },
  ]);
  expect(blocks.map((b) => [b.file, b.firstLine, b.text])).toEqual([
    ["a", 4, "one\n\nthree"],
    ["a", 9, "far"],
    ["b", 10, "other"],
  ]);
  expect(blocksOf([])).toEqual([]);
});

test("an offset belongs to the line it falls on, at both edges of every line", () => {
  const [block] = blocksOf([
    { file: "a", line: 4, text: "one" },
    { file: "a", line: 5, text: "" },
    { file: "a", line: 6, text: "three" },
  ]);
  if (block === undefined) throw new Error("no block");
  // "one\n" is 0-3, "\n" is 4, "three" is 5-9.
  expect([0, 3, 4, 5, 9].map((o) => lineAt(block, o))).toEqual([4, 4, 5, 6, 6]);
});
