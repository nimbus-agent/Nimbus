// A share's file sink takes an absolute path only. A relative path used to be resolved against the
// Gateway process's own directory, so the file landed wherever the Gateway was started; the CLI now
// resolves `--out` against its own directory, and the Gateway refuses anything it would have to guess.
import { describe, expect, test } from "bun:test";
import { isAbsoluteSharePath } from "./share-rpc.ts";

describe("isAbsoluteSharePath", () => {
  test("on Windows, a drive with a separator, or a UNC path", () => {
    for (const p of ["C:\\shares\\out.json", "c:/shares/out.json", "\\\\host\\share\\out.json"]) {
      expect(isAbsoluteSharePath(p, "win32"), p).toBe(true);
    }
    for (const p of ["\\out.json", "/out.json", "C:out.json", "out.json", ".\\out.json", ""]) {
      expect(isAbsoluteSharePath(p, "win32"), p).toBe(false);
    }
  });

  test("elsewhere, a path from the root", () => {
    expect(isAbsoluteSharePath("/shares/out.json", "linux")).toBe(true);
    expect(isAbsoluteSharePath("/shares/out.json", "darwin")).toBe(true);
    for (const p of ["out.json", "./out.json", "~/out.json", ""]) {
      expect(isAbsoluteSharePath(p, "linux"), p).toBe(false);
    }
  });
});

describe("isAbsoluteSharePath, Windows device paths (review 2026-12-22)", () => {
  test("a device or verbatim path is refused, except a verbatim drive path", () => {
    for (const p of ["\\\\.\\pipe\\x", "\\\\?\\GLOBALROOT\\x", "//./pipe/x", "\\\\?\\UNC\\h\\s"]) {
      expect(isAbsoluteSharePath(p, "win32"), p).toBe(false);
    }
    expect(isAbsoluteSharePath("\\\\?\\C:\\shares\\out.json", "win32")).toBe(true);
    expect(isAbsoluteSharePath("\\\\host\\share\\out.json", "win32")).toBe(true);
  });
});
