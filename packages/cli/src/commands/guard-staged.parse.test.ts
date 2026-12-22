import { describe, expect, test } from "bun:test";
import { chunkAdded, parseAddedLines, type StagedLine } from "./guard-staged.ts";

/** The staged-diff reader and the chunking, on literal `git diff -U0` text. */

describe("parseAddedLines", () => {
  test("added lines carry the new file's line numbers; removed lines and headers are skipped", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3,2 +3,3 @@ export function f() {",
      "-old one",
      "-old two",
      "+new one",
      "+++ looks like a header",
      "+--- and so does this",
      "@@ -10 +11 @@",
      "-x",
      "+y\r",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(parseAddedLines(diff)).toEqual([
      { file: "src/a.ts", line: 3, text: "new one" },
      { file: "src/a.ts", line: 4, text: "++ looks like a header" },
      { file: "src/a.ts", line: 5, text: "--- and so does this" },
      { file: "src/a.ts", line: 11, text: "y" },
    ]);
  });

  test("a deleted file, a binary file and a pure deletion add nothing", () => {
    const diff = [
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-a",
      "-b",
      "diff --git a/img.png b/img.png",
      "new file mode 100644",
      "Binary files /dev/null and b/img.png differ",
      "diff --git a/k.txt b/k.txt",
      "--- a/k.txt",
      "+++ b/k.txt",
      "@@ -4 +3,0 @@",
      "-gone",
    ].join("\n");
    expect(parseAddedLines(diff)).toEqual([]);
  });

  test("a quoted path is unquoted, octal escapes as UTF-8", () => {
    const diff = [
      'diff --git "a/caf\\303\\251 \\"x\\".txt" "b/caf\\303\\251 \\"x\\".txt"',
      '+++ "b/caf\\303\\251 \\"x\\"\\t.txt"',
      "@@ -0,0 +1 @@",
      "+hello",
    ].join("\n");
    expect(parseAddedLines(diff)).toEqual([{ file: 'café "x"\t.txt', line: 1, text: "hello" }]);
  });

  test("a context line (not produced by -U0) still advances the line number", () => {
    const diff = ["+++ b/f", "@@ -1,2 +1,2 @@", " same", "-old", "+new"].join("\n");
    expect(parseAddedLines(diff)).toEqual([{ file: "f", line: 2, text: "new" }]);
  });
});

describe("chunkAdded", () => {
  const line = (n: number, text: string): StagedLine => ({ file: "f", line: n, text });

  test("splits by line count and by bytes, keeping order", () => {
    const lines = Array.from({ length: 7 }, (_, i) => line(i + 1, "abcd"));
    expect(chunkAdded(lines, 3, 1000).map((c) => c.length)).toEqual([3, 3, 1]);
    expect(chunkAdded(lines, 100, 10).map((c) => c.length)).toEqual([2, 2, 2, 1]);
    expect(chunkAdded(lines, 3, 1000).flat()).toEqual(lines);
    expect(chunkAdded([])).toEqual([]);
  });

  test("a line longer than a chunk goes as pieces with one line number, never split inside a character", () => {
    const text = "é".repeat(9); // 18 bytes
    const chunks = chunkAdded([line(5, text)], 100, 8);
    const pieces = chunks.flat();
    expect(pieces.every((p) => p.line === 5)).toBe(true);
    expect(pieces.map((p) => p.text).join("")).toBe(text);
    for (const c of chunks) {
      expect(
        c.reduce((n, p) => n + new TextEncoder().encode(p.text).length, 0),
      ).toBeLessThanOrEqual(8);
    }
  });
});
