import { describe, expect, test } from "bun:test";
import { posix, win32 } from "node:path";
import { parseScanRoot, ScanRootInvalidError, scanScopeFor } from "./scan-scope.ts";

describe("parseScanRoot", () => {
  test("an absolute POSIX path is normalised", () => {
    expect(parseScanRoot("/repo/a/../b/", posix)).toBe("/repo/b");
  });
  test("a Windows drive or UNC path is accepted; the \\\\?\\ prefix is stripped", () => {
    expect(parseScanRoot("C:\\repo\\a", win32)).toBe("C:\\repo\\a"); // cross-platform-ok
    expect(parseScanRoot("\\\\server\\share\\repo", win32)).toBe("\\\\server\\share\\repo"); // cross-platform-ok
    expect(parseScanRoot("\\\\?\\C:\\repo", win32)).toBe("C:\\repo"); // cross-platform-ok
  });
  test("refuses a relative, empty, too long or control-character path, and a Windows device or rooted-relative one", () => {
    const bad: Array<[string, typeof posix]> = [
      ["repo/a", posix],
      ["", posix],
      [`/${"a".repeat(1_024)}`, posix],
      ["/repo\u0000x", posix],
      ["/repo\nx", posix],
      ["\\repo", win32],
      ["\\\\.\\pipe\\x", win32],
      ["C:repo", win32],
    ];
    for (const [raw, p] of bad) expect(() => parseScanRoot(raw, p)).toThrow(ScanRootInvalidError);
  });
  test("a non-string is refused", () => {
    expect(() => parseScanRoot(42, posix)).toThrow(ScanRootInvalidError);
  });
});

describe("scanScopeFor", () => {
  const meta = (repoRoot: string, file: string) => JSON.stringify({ repoRoot, file });

  test("keeps a filesystem item whose file is inside the root, and drops a sibling with the same prefix", () => {
    const s = scanScopeFor("/repo/a", posix);
    expect(s.contains("filesystem", meta("/repo", "a/x.ts"))).toBe(true);
    expect(s.contains("filesystem", meta("/repo/a", "x.ts"))).toBe(true);
    expect(s.contains("filesystem", meta("/repo", "ab/x.ts"))).toBe(false);
    expect(s.contains("filesystem", meta("/other", "a/x.ts"))).toBe(false);
  });
  test("a root that is the file itself matches it", () => {
    expect(
      scanScopeFor("/repo/a/x.ts", posix).contains("filesystem", meta("/repo", "a/x.ts")),
    ).toBe(true);
  });
  test("a file that climbs out of its repository never matches", () => {
    const s = scanScopeFor("/repo", posix);
    expect(s.contains("filesystem", meta("/repo/sub", "../../etc/x"))).toBe(false);
    expect(s.contains("filesystem", meta("/repo", "/etc/x"))).toBe(false);
  });
  test("an item of another service, or without a repoRoot and file, is out of scope", () => {
    const s = scanScopeFor("/repo", posix);
    expect(s.contains("slack", meta("/repo", "a.ts"))).toBe(false);
    expect(s.contains("filesystem", "{}")).toBe(false);
    expect(s.contains("filesystem", null)).toBe(false);
    expect(s.contains("filesystem", "not json")).toBe(false);
  });
  test("on Windows the comparison ignores case and accepts either separator in file", () => {
    const s = scanScopeFor("C:\\Repo\\A", win32);
    expect(s.contains("filesystem", meta("c:\\repo", "a/x.ts"))).toBe(true);
    expect(s.contains("filesystem", meta("C:\\Repo", "a\\x.ts"))).toBe(true);
    expect(s.contains("filesystem", meta("C:\\Repo", "ab/x.ts"))).toBe(false);
  });
});
