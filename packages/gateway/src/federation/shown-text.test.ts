import { describe, expect, test } from "bun:test";
import { shownInputs, shownWords } from "./shown-text.ts";

describe("shownWords", () => {
  test("a colleague's words take one line of at most 300 characters", () => {
    expect(shownWords("release\nreview")).toBe("release review");
    expect(shownWords("x".repeat(300))).toBe("x".repeat(300));
    expect(shownWords("x".repeat(301))).toBe(`${"x".repeat(299)}…`);
  });
});

describe("shownInputs", () => {
  test("short inputs take one line, longer ones a line for each field", () => {
    expect(shownInputs({ sql: "select 1" })).toBe('{"sql":"select 1"}');
    const sql = `select ${"a, ".repeat(40)}b`;
    expect(shownInputs({ sql, limit: 5 })).toBe(`{\n  "sql": "${sql}",\n  "limit": 5\n}`);
  });

  test.each([
    ["none given", undefined, "none"],
    ["none in it", {}, "{}"],
    ["null", null, "null"],
    ["a plain value", "select 1", '"select 1"'],
  ])("%s", (_what, args, shown) => {
    expect(shownInputs(args)).toBe(shown);
  });

  test("nothing is masked, and hidden characters are shown as escapes", () => {
    expect(shownInputs({ authToken: "abc", q: "a\u202eb\u200bc\u3164\nd" })).toBe(
      String.raw`{"authToken":"abc","q":"a\u202eb\u200bc\u3164\nd"}`,
    );
  });

  test("inputs too long to read in a question have no text", () => {
    // The layout around the value takes 13 characters.
    expect(shownInputs({ a: "x".repeat(8_000 - 13) })).toHaveLength(8_000);
    expect(shownInputs({ a: "x".repeat(8_001 - 13) })).toBeUndefined();
    // Escapes count too: they are what the person has to read.
    expect(shownInputs({ a: "\u200b".repeat(2_000) })).toBeUndefined();
  });
});
