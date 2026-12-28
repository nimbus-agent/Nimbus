import { describe, expect, test } from "bun:test";

import { cursorRows, screenRows, tailRows } from "./screen-rows.ts";

describe("screenRows", () => {
  test("cuts at the width and at line breaks, counting wide characters", () => {
    expect(screenRows("abcdef\n\ngh", 4)).toEqual(["abcd", "ef", "", "gh"]);
    expect(screenRows("中文中", 4)).toEqual(["中文", "中"]);
    expect(screenRows("", 10)).toEqual([""]);
  });

  test("never splits an emoji or a combining mark", () => {
    expect(screenRows("a👩‍👩‍👧é", 3)).toEqual(["a👩‍👩‍👧", "é"]);
  });
});

describe("tailRows", () => {
  const text = Array.from({ length: 10 }, (_, i) => `line ${String(i)}`).join("\n");

  test("keeps the last rows and says how many are above", () => {
    expect(tailRows(text, 40, 4)).toEqual(["… 7 lines above", "line 7", "line 8", "line 9"]);
    expect(tailRows(text, 40, 10)).toHaveLength(10);
    expect(tailRows(text, 40, 1)).toEqual(["… 10 lines above"]);
    expect(tailRows(text, 40, 0)).toEqual([]);
  });

  test("a very long line is many rows", () => {
    expect(tailRows("x".repeat(1000), 50, 3)).toHaveLength(3);
  });
});

describe("cursorRows", () => {
  test("marks the character under the cursor, and a space past the end of a line", () => {
    expect(cursorRows("abc", 1, 20, 6)).toEqual([{ before: "a", at: "b", after: "c" }]);
    expect(cursorRows("ab", 2, 20, 6)).toEqual([{ before: "ab", at: " ", after: "" }]);
    expect(cursorRows("ab\ncd", 2, 20, 6)).toEqual([
      { before: "ab", at: " ", after: "" },
      { before: "cd", at: "", after: "" },
    ]);
  });

  test("a full row puts the cursor on the next one", () => {
    expect(cursorRows("abcd", 4, 4, 6)).toEqual([
      { before: "abcd", at: "", after: "" },
      { before: "", at: " ", after: "" },
    ]);
  });

  test("shows at most the given rows, around the cursor", () => {
    const text = "1\n2\n3\n4\n5\n6\n7\n8";
    const at = (cursor: number): string[] =>
      cursorRows(text, cursor, 20, 3).map((r) => `${r.before}${r.at}${r.after}`);
    expect(at(text.length)).toEqual(["6", "7", "8 "]);
    expect(at(0)).toEqual(["1", "2", "3"]);
    expect(at(8)).toEqual(["3", "4", "5"]);
  });
});
