import { describe, expect, test } from "bun:test";

import { compileNamePattern } from "./name-pattern.ts";

function matches(pattern: string, relPath: string): boolean {
  const name = relPath.split("/").at(-1) ?? relPath;
  return compileNamePattern(pattern)(relPath, name);
}

describe("compileNamePattern", () => {
  test("without a wildcard the name must contain the text, case ignored", () => {
    expect(matches("report", "a/Quarterly-REPORT.md")).toBe(true);
    expect(matches("report", "report-folder/notes.md")).toBe(false);
  });

  test("`*` and `?` match the whole name", () => {
    expect(matches("*.md", "a/b/Notes.MD")).toBe(true);
    expect(matches("*.md", "notes.md.bak")).toBe(false);
    expect(matches("v?.txt", "v1.txt")).toBe(true);
    expect(matches("v?.txt", "v10.txt")).toBe(false);
    expect(matches("*report*2026*", "my report of 2026.pdf")).toBe(true);
  });

  test("a pattern with a slash is matched against the path below the folder", () => {
    expect(matches("docs/*.md", "docs/a.md")).toBe(true);
    expect(matches("docs/*.md", "docs/deep/a.md")).toBe(false);
    expect(matches("docs/**/*.md", "docs/a.md")).toBe(true);
    expect(matches("docs/**/*.md", "docs/deep/er/a.md")).toBe(true);
    expect(matches("./docs/*.md", "docs/a.md")).toBe(true);
    expect(matches("docs\\a", "x/docs/a.md")).toBe(true);
  });

  test("composed and decomposed accents are the same name", () => {
    expect(matches("caf\u00e9", "cafe\u0301.txt")).toBe(true);
  });

  test("many stars against a long name finish at once", () => {
    const started = performance.now();
    expect(matches(`${"*a".repeat(40)}b`, "a".repeat(5_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
