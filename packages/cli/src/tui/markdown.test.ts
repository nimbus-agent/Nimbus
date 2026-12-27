import { describe, expect, test } from "bun:test";

import { type Line, renderMarkdown, type Span } from "./markdown.ts";

const plain = (lines: Line[]): string[] => lines.map((l) => l.map((s) => s.text).join(""));
const styled = (lines: Line[]): Span[] => lines.flat().filter((s) => Object.keys(s).length > 1);

describe("renderMarkdown", () => {
  test("headings, lists with their nesting, numbers and quotes", () => {
    const lines = renderMarkdown("## Title\n- one\n  * two\n3. three\n> said", null);
    expect(plain(lines)).toEqual(["Title", "• one", "  • two", "3. three", "│ said"]);
    expect(lines[0]).toEqual([{ text: "Title", bold: true }]);
  });

  test("bold, italic, code and links", () => {
    const lines = renderMarkdown("a **b** *c* `d*e*` [f](https://x.test/g)", null);
    expect(plain(lines)).toEqual(["a b c d*e* f (https://x.test/g)"]);
    expect(styled(lines)).toEqual([
      { text: "b", bold: true },
      { text: "c", italic: true },
      { text: "d*e*", code: true },
    ]);
  });

  test("a marker without its partner stays as text", () => {
    for (const text of [
      "2 * 3 * 4",
      "**open",
      "a `tick",
      "[no](",
      "[x] done",
      "a ** b",
      "*",
      "``",
    ]) {
      expect(plain(renderMarkdown(text, null))).toEqual([text]);
      expect(styled(renderMarkdown(text, null))).toEqual([]);
    }
  });

  test("code is indented, dim and never reformatted, and its fences are not shown", () => {
    const lines = renderMarkdown("see:\n```ts\n**a** - b\n```\n**c**", null);
    expect(plain(lines)).toEqual(["see:", "  **a** - b", "c"]);
    expect(lines[1]).toEqual([{ text: "  **a** - b", dim: true }]);
  });

  test("takes the fence that was open before the block", () => {
    const lines = renderMarkdown("```\n# no heading\n~~~~\n# heading", "~~~");
    expect(plain(lines)).toEqual(["  ```", "  # no heading", "heading"]);
  });

  test("tables and unknown forms are shown as written", () => {
    expect(plain(renderMarkdown("| **a** | b |\n|---|---|\n<div>", null))).toEqual([
      "| **a** | b |",
      "|---|---|",
      "<div>",
    ]);
  });

  test("control and direction characters never reach the screen", () => {
    const esc = String.fromCharCode(0x1b);
    const override = String.fromCharCode(0x202e);
    expect(plain(renderMarkdown(`a${esc}[2Jb${override}c\r`, null))).toEqual(["a[2Jbc"]);
  });

  test("a very long line with markers that never close is read once", () => {
    const long = "* a [b `".repeat(20_000);
    expect(plain(renderMarkdown(`x ${long}`, null))[0]?.length).toBeGreaterThan(
      long.length - 100_000,
    );
  });
});
