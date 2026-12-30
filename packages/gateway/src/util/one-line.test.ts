import { describe, expect, test } from "bun:test";
import { oneLine } from "./one-line.ts";

describe("oneLine", () => {
  test.each([
    ["a line break", "a\nb", "a b"],
    ["Windows line breaks and tabs", "a\r\n\t b", "a b"],
    ["a line separator", "a\u2028b\u2029c\u0085d", "a b c d"],
    ["an escape code", "a\u001b[2Kb\u009b1mc", "a [2Kb 1mc"],
    ["a run of spaces", `a${" ".repeat(200)}b`, "a b"],
    ["spaces with hidden characters between them", `a${" \u200b".repeat(200)}b`, "a b"],
    ["wide, thin and no-break spaces", "a\u3000\u2009\u00a0\u202fb", "a b"],
    ["letters that look like nothing", `a${"\u3164\uffa0\u115f".repeat(50)}b`, "ab"],
    ["the empty Braille cell", `a${"\u2800".repeat(50)}b`, "a b"],
    ["direction marks", "a\u202eb\u2066c\u200fd", "abcd"],
    ["blanks at both ends", " \n a b \t ", "a b"],
    ["nothing to change", "release review (café, 東京)", "release review (café, 東京)"],
    ["nothing at all", "", ""],
  ])("%s", (_what, text, shown) => {
    expect(oneLine(text, 300)).toBe(shown);
  });

  test("at most `max` characters, the ellipsis included, and never half of one", () => {
    expect(oneLine("abcdef", 6)).toBe("abcdef");
    expect(oneLine("abcdefg", 6)).toBe("abcde…");
    expect(oneLine("😀".repeat(6), 6)).toBe("😀".repeat(6));
    expect(oneLine("😀".repeat(7), 6)).toBe(`${"😀".repeat(5)}…`);
  });
});
