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

  test("code closes at as many backticks as it opened with", () => {
    const lines = renderMarkdown("a ``x`y`` b `` `z` `` c ``d` e", null);
    expect(plain(lines)).toEqual(["a x`y b `z` c ``d` e"]);
    expect(styled(lines)).toEqual([
      { text: "x`y", code: true },
      { text: "`z`", code: true },
    ]);
  });

  test("a marker inside code does not end bold or italic", () => {
    expect(renderMarkdown("**Use `a**b` now** *`*` x*", null)).toEqual([
      [
        { text: "Use ", bold: true },
        { text: "a**b", bold: true, code: true },
        { text: " now", bold: true },
        { text: " " },
        { text: "*", italic: true, code: true },
        { text: " x", italic: true },
      ],
    ]);
  });

  test("underscores mark whole words, as in the status line under an answer", () => {
    const line = "_Status in the index: my_shop#1 is open (GitHub)._";
    expect(renderMarkdown(line, null)).toEqual([[{ text: line.slice(1, -1), italic: true }]]);
    expect(plain(renderMarkdown("say (_this_), **_that_**", null))).toEqual(["say (this), that"]);
    expect(renderMarkdown("_**both**_", null)).toEqual([
      [{ text: "both", bold: true, italic: true }],
    ]);
  });

  test("a marker without its partner stays as text", () => {
    for (const text of [
      "2 * 3 * 4",
      "**open",
      "my_file_name and __init__",
      "_open",
      "_open_file",
      "_user_@example.test",
      "_tests_/unit",
      "https://x.test/_a_/b",
      "a _ b _ c",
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

  test("a very long line of brackets before a link is read once", () => {
    const searched: string[] = [];
    const { indexOf } = String.prototype;
    String.prototype.indexOf = function (this: string, wanted: string, from?: number): number {
      if (this.length > 20_000) searched.push(wanted);
      return indexOf.call(this, wanted, from);
    };
    let lines: Line[] = [];
    try {
      lines = renderMarkdown(`${"[".repeat(20_000)}x](https://x.test) [y](z)`, null);
    } finally {
      String.prototype.indexOf = indexOf;
    }
    expect(plain(lines)[0]?.endsWith("[x (https://x.test) y (z)")).toBe(true);
    expect(searched.length).toBeLessThan(20);
  });

  test("a very long line with markers that never close is read once", () => {
    const long = "* a [b `".repeat(20_000);
    expect(plain(renderMarkdown(`x ${long}`, null))[0]?.length).toBeGreaterThan(
      long.length - 100_000,
    );
  });
});
