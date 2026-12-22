import { describe, expect, test } from "bun:test";
import { posix, win32 } from "node:path";
import { isWithin, parseTourRoot, scopeRoots, TourRootInvalidError } from "./tour-scope.ts";

describe("parseTourRoot", () => {
  test("absent means unscoped", () => {
    expect(parseTourRoot(undefined, posix)).toBeUndefined();
  });

  test.each([null, "", 7, {}, "relative/dir", "a".repeat(1025), "/repo\u0000x", "/repo\nx"])(
    "refuses %p",
    (raw) => {
      expect(() => parseTourRoot(raw, posix)).toThrow(TourRootInvalidError);
    },
  );

  test("a POSIX absolute path is resolved", () => {
    expect(parseTourRoot("/repo/./src/", posix)).toBe("/repo/src");
  });

  test("on win32 a drive path or a UNC path is accepted; a drive-less one is refused", () => {
    expect(parseTourRoot(String.raw`C:\repo\src\ `.trimEnd(), win32)).toBe(String.raw`C:\repo\src`);
    expect(parseTourRoot("c:/repo", win32)).toBe(String.raw`c:\repo`);
    expect(parseTourRoot(String.raw`\\server\share\repo`, win32)).toBe(
      String.raw`\\server\share\repo`,
    );
    expect(() => parseTourRoot(String.raw`\repo`, win32)).toThrow(TourRootInvalidError);
    expect(() => parseTourRoot("/repo", win32)).toThrow(TourRootInvalidError);
  });

  test("on win32 the extended-length prefix is stripped", () => {
    expect(parseTourRoot(String.raw`\\?\C:\repo`, win32)).toBe(String.raw`C:\repo`);
  });
});

describe("isWithin", () => {
  test("equal, inside, outside, a sibling that shares a prefix, and a child named ..foo", () => {
    expect(isWithin("/repo", "/repo", posix)).toBe(true);
    expect(isWithin("/repo", "/repo/src", posix)).toBe(true);
    expect(isWithin("/repo", "/other", posix)).toBe(false);
    expect(isWithin("/repo/src", "/repo/src-old/x.ts", posix)).toBe(false);
    expect(isWithin("/repo", "/repo/..foo", posix)).toBe(true);
    expect(isWithin("/repo/src", "/repo", posix)).toBe(false);
  });

  test("on win32 the comparison ignores case and drive-letter case", () => {
    expect(isWithin(String.raw`C:\Repo`, String.raw`c:\repo\SRC`, win32)).toBe(true);
    expect(isWithin(String.raw`C:\repo`, String.raw`D:\repo`, win32)).toBe(false);
  });
});

describe("scopeRoots", () => {
  test("a folder inside a root narrows it, with the root-relative part /-separated", () => {
    expect(scopeRoots([String.raw`C:\mono`], String.raw`c:\mono\packages\gw`, win32)).toEqual([
      { root: String.raw`C:\mono`, under: "packages/gw" },
    ]);
  });

  test("a folder equal to a root keeps it whole", () => {
    expect(scopeRoots(["/repo"], "/repo", posix)).toEqual([{ root: "/repo" }]);
  });

  test("a parent folder keeps every root under it whole, and drops the rest", () => {
    expect(scopeRoots(["/w/a", "/w/b", "/elsewhere"], "/w", posix)).toEqual([
      { root: "/w/a" },
      { root: "/w/b" },
    ]);
  });

  test("nested roots: the most specific root comes first", () => {
    expect(scopeRoots(["/mono", "/mono/pkg"], "/mono/pkg/src", posix)).toEqual([
      { root: "/mono/pkg", under: "src" },
      { root: "/mono", under: "pkg/src" },
    ]);
  });

  test("a folder outside every root matches none", () => {
    expect(scopeRoots(["/repo"], "/other", posix)).toEqual([]);
  });
});
