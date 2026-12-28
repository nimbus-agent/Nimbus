import { describe, expect, test } from "bun:test";
import {
  findCrossPlatformIssues,
  findIgnoredRmRetryIssues,
  isProductionSource,
} from "./check-cross-platform.ts";

describe("cross-platform audit detector (Windows-separator scope)", () => {
  test("flags a drive-letter absolute path in a toBe assertion", () => {
    const src = `expect(p).toBe("C:\\\\Users\\\\me\\\\data.db");\n`;
    const issues = findCrossPlatformIssues(src, "x.test.ts");
    expect(issues.length).toBe(1);
    expect(issues[0]?.line).toBe(1);
  });

  test("flags a backslash-separated path in toContain", () => {
    const src = `expect(out).toContain("data\\\\nimbus.db");\n`;
    expect(findCrossPlatformIssues(src, "x.test.ts").length).toBe(1);
  });

  test("flags a UNC path", () => {
    const src = `expect(p).toEqual("\\\\\\\\server\\\\share\\\\f.db");\n`;
    expect(findCrossPlatformIssues(src, "x.test.ts").length).toBe(1);
  });

  test(String.raw`flags an explicit relative path (.\ and ..\)`, () => {
    const rel = `expect(p).toBe(".\\\\rel\\\\x.ts");\n`;
    const parent = `expect(q).toBe("..\\\\up\\\\y.ts");\n`;
    expect(findCrossPlatformIssues(rel, "x.test.ts").length).toBe(1);
    expect(findCrossPlatformIssues(parent, "x.test.ts").length).toBe(1);
  });

  test("ignores a line with the // cross-platform-ok escape hatch", () => {
    const src = `expect(p).toBe("C:\\\\tmp\\\\x.db"); // cross-platform-ok\n`;
    expect(findCrossPlatformIssues(src, "x.test.ts").length).toBe(0);
  });

  test("ignores POSIX-absolute paths, URLs, and non-path strings (Windows-only scope)", () => {
    const src =
      `expect(u).toBe("https://api.example.com/v1/x");\n` +
      `expect(s).toBe("hello world");\n` +
      `expect(sock).toBe("/tmp/nimbus/data.sock");\n` +
      `expect(route).toBe("/oauth/v2/authorize");\n`;
    expect(findCrossPlatformIssues(src, "x.test.ts").length).toBe(0);
  });
});

describe("cross-platform audit: rm retry options Bun ignores", () => {
  const call = `rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });`;

  test("flags maxRetries in production code, with its line", () => {
    const issues = findIgnoredRmRetryIssues(`const a = 1;\n${call}\n`, "x.ts");
    expect(issues).toEqual([{ file: "x.ts", line: 2, text: call }]);
  });

  test("ignores a comment that names it", () => {
    const src =
      "// Bun ignores maxRetries\n" +
      "/**\n * `{ maxRetries: 30 }` still fails EBUSY\n */\n" +
      "const a = 1; // not maxRetries\n";
    expect(findIgnoredRmRetryIssues(src, "x.ts")).toEqual([]);
  });

  test("keeps the line number after a block comment", () => {
    const issues = findIgnoredRmRetryIssues(`/*\n * note\n */\n${call}\n`, "x.ts");
    expect(issues.map((i) => i.line)).toEqual([4]);
  });

  test("ignores a line with the // cross-platform-ok escape hatch", () => {
    expect(findIgnoredRmRetryIssues(`${call} // cross-platform-ok\n`, "x.ts")).toEqual([]);
  });

  test("leaves test files and test support out", () => {
    for (const file of [
      "packages/gateway/src/a.test.ts",
      "packages/ui/src/a.spec.tsx",
      "packages/gateway/src/testing/a.ts",
      "packages/gateway/src/x/__fixtures__/a.ts",
      "packages/gateway/src/x/a.test-helpers.ts",
    ]) {
      expect(isProductionSource(file)).toBe(false);
    }
    expect(isProductionSource("packages/gateway/src/x/testing-mode.ts")).toBe(true);
    expect(isProductionSource("packages/cli/src/commands/a.ts")).toBe(true);
  });
});
