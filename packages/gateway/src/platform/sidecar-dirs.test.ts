import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { SIDECAR_DIR_ENV, sidecarSearchDirs } from "./sidecar-dirs.ts";

const APP_EXEC = "/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway";

describe("sidecarSearchDirs", () => {
  test("unset env gives only the exe directory", () => {
    expect(sidecarSearchDirs("/opt/nimbus/gw", {}, "linux", path.posix)).toEqual(["/opt/nimbus"]);
  });
  test("an absolute env dir comes first", () => {
    expect(
      sidecarSearchDirs(
        "/opt/nimbus/gw",
        { [SIDECAR_DIR_ENV]: "/usr/lib/nimbus" },
        "linux",
        path.posix,
      ),
    ).toEqual(["/usr/lib/nimbus", "/opt/nimbus"]);
  });
  test("empty and relative env values are ignored", () => {
    for (const v of ["", "rel/dir"]) {
      expect(
        sidecarSearchDirs("/opt/nimbus/gw", { [SIDECAR_DIR_ENV]: v }, "linux", path.posix),
      ).toEqual(["/opt/nimbus"]);
    }
  });
  test("darwin .app adds the Frameworks folder", () => {
    expect(sidecarSearchDirs(APP_EXEC, {}, "darwin", path.posix)).toEqual([
      "/Applications/Nimbus.app/Contents/MacOS",
      "/Applications/Nimbus.app/Contents/Frameworks",
    ]);
  });
  test("darwin Contents/MacOS outside an .app adds nothing", () => {
    expect(sidecarSearchDirs("/home/u/Contents/MacOS/x", {}, "darwin", path.posix)).toEqual([
      "/home/u/Contents/MacOS",
    ]);
  });
  test("linux with an .app-looking path adds nothing", () => {
    expect(sidecarSearchDirs(APP_EXEC, {}, "linux", path.posix)).toEqual([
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
      ),
    ).toEqual(["/opt/nimbus"]);
  });
  test("win32 paths use the win32 flavour", () => {
    const exec = String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\nimbus-gateway.exe`;
    expect(
      sidecarSearchDirs(exec, { [SIDECAR_DIR_ENV]: String.raw`D:\side` }, "win32", path.win32),
    ).toEqual([String.raw`D:\side`, String.raw`C:\Users\u\AppData\Local\Programs\Nimbus`]);
  });
});
