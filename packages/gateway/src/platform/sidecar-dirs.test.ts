import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { SIDECAR_DIR_ENV, sidecarCandidates, sidecarSearchDirs } from "./sidecar-dirs.ts";

const APP_EXEC = "/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway";
const ID = (p: string): string => p;

describe("sidecarSearchDirs", () => {
  test("unset env gives only the exe directory", () => {
    expect(sidecarSearchDirs("/opt/nimbus/gw", {}, "linux", path.posix, ID)).toEqual([
      "/opt/nimbus",
    ]);
  });
  test("an absolute env dir comes first", () => {
    expect(
      sidecarSearchDirs(
        "/opt/nimbus/gw",
        { [SIDECAR_DIR_ENV]: "/usr/lib/nimbus" },
        "linux",
        path.posix,
        ID,
      ),
    ).toEqual(["/usr/lib/nimbus", "/opt/nimbus"]);
  });
  test("empty and relative env values are ignored", () => {
    for (const v of ["", "rel/dir"]) {
      expect(
        sidecarSearchDirs("/opt/nimbus/gw", { [SIDECAR_DIR_ENV]: v }, "linux", path.posix, ID),
      ).toEqual(["/opt/nimbus"]);
    }
  });
  test("darwin .app adds the Frameworks folder", () => {
    expect(sidecarSearchDirs(APP_EXEC, {}, "darwin", path.posix, ID)).toEqual([
      "/Applications/Nimbus.app/Contents/MacOS",
      "/Applications/Nimbus.app/Contents/Frameworks",
    ]);
  });
  test("darwin Contents/MacOS outside an .app adds nothing", () => {
    expect(sidecarSearchDirs("/home/u/Contents/MacOS/x", {}, "darwin", path.posix, ID)).toEqual([
      "/home/u/Contents/MacOS",
    ]);
  });
  test("linux with an .app-looking path adds nothing", () => {
    expect(sidecarSearchDirs(APP_EXEC, {}, "linux", path.posix, ID)).toEqual([
      "/Applications/Nimbus.app/Contents/MacOS",
    ]);
  });
  test("env equal to the exe directory is not duplicated", () => {
    expect(
      sidecarSearchDirs(
        "/opt/nimbus/gw",
        { [SIDECAR_DIR_ENV]: "/opt/nimbus" },
        "linux",
        path.posix,
        ID,
      ),
    ).toEqual(["/opt/nimbus"]);
  });
  test("a symlinked darwin executable also searches the real bundle", () => {
    const link = "/Users/u/.local/bin/nimbus-gateway";
    const real = (p: string): string => (p === link ? APP_EXEC : p);
    expect(sidecarSearchDirs(link, {}, "darwin", path.posix, real)).toEqual([
      "/Users/u/.local/bin",
      "/Applications/Nimbus.app/Contents/MacOS",
      "/Applications/Nimbus.app/Contents/Frameworks",
    ]);
  });
  test("a realpath equal to the path adds nothing", () => {
    const same = (p: string): string => p;
    expect(sidecarSearchDirs(APP_EXEC, {}, "darwin", path.posix, same)).toEqual([
      "/Applications/Nimbus.app/Contents/MacOS",
      "/Applications/Nimbus.app/Contents/Frameworks",
    ]);
    expect(sidecarSearchDirs("/opt/nimbus/gw", {}, "linux", path.posix, same)).toEqual([
      "/opt/nimbus",
    ]);
  });
  test("a throwing realpath adds nothing", () => {
    const boom = (): string => {
      throw new Error("ENOENT");
    };
    expect(
      sidecarSearchDirs("/Users/u/.local/bin/nimbus-gateway", {}, "linux", path.posix, boom),
    ).toEqual(["/Users/u/.local/bin"]);
  });
  test("linux follows the link without a Frameworks dir", () => {
    const real = (p: string): string => (p === "/usr/local/bin/x" ? "/opt/n/x" : p);
    expect(sidecarSearchDirs("/usr/local/bin/x", {}, "linux", path.posix, real)).toEqual([
      "/usr/local/bin",
      "/opt/n",
    ]);
  });
  test("win32 paths use the win32 flavour", () => {
    const exec = String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\nimbus-gateway.exe`;
    expect(
      sidecarSearchDirs(exec, { [SIDECAR_DIR_ENV]: String.raw`D:\side` }, "win32", path.win32, ID),
    ).toEqual([String.raw`D:\side`, String.raw`C:\Users\u\AppData\Local\Programs\Nimbus`]);
  });
  test("override, exe dir, then the real dir, in that order", () => {
    const link = "/Users/u/.local/bin/nimbus-gateway";
    const real = (p: string): string => (p === link ? APP_EXEC : p);
    expect(
      sidecarSearchDirs(link, { [SIDECAR_DIR_ENV]: "/usr/lib/nimbus" }, "linux", path.posix, real),
    ).toEqual([
      "/usr/lib/nimbus",
      "/Users/u/.local/bin",
      "/Applications/Nimbus.app/Contents/MacOS",
    ]);
  });
  test("a real dir already in the list is not duplicated", () => {
    const real = (p: string): string => (p === "/opt/a/x" ? "/opt/b/x" : p);
    expect(
      sidecarSearchDirs("/opt/a/x", { [SIDECAR_DIR_ENV]: "/opt/b" }, "linux", path.posix, real),
    ).toEqual(["/opt/b", "/opt/a"]);
  });
});

describe("sidecarCandidates", () => {
  test("forwards an injected realpath", () => {
    const real = (p: string): string => (p === "/usr/local/bin/x" ? "/opt/n/x" : p);
    expect(sidecarCandidates("vec0.so", "/usr/local/bin/x", {}, "linux", path.posix, real)).toEqual(
      ["/usr/local/bin/vec0.so", "/opt/n/vec0.so"],
    );
  });
});
