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

  test("inputs that only the layout makes too long take one line", () => {
    const ids = Array.from({ length: 1_500 }, (_, i) => i % 10);
    expect(shownInputs({ ids })).toBe(JSON.stringify({ ids }));
  });

  test("inputs too long to read in a question have no text", () => {
    // `{"a":""}` takes 8 characters.
    expect(shownInputs({ a: "x".repeat(8_000 - 8) })).toHaveLength(8_000);
    expect(shownInputs({ a: "x".repeat(8_001 - 8) })).toBeUndefined();
    // Escapes count too: they are what the person has to read.
    expect(shownInputs({ a: "\u200b".repeat(2_000) })).toBeUndefined();
  });

  test("inputs that are too long are not laid out before they are refused", () => {
    // Laid out, 1 MB of deeply nested inputs takes more than 1 GB.
    let written = 0;
    const args = {
      toJSON: () => {
        written += 1;
        return "x".repeat(8_001);
      },
    };
    expect(shownInputs(args)).toBeUndefined();
    expect(written).toBe(1);
  });
});
