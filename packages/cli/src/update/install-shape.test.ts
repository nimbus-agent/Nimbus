import { describe, expect, test } from "bun:test";

import {
  type InstallShape,
  installedCliPath,
  isScriptInstall,
  readMsiInstalledMarker,
  scriptInstallDir,
} from "./install-shape.ts";

const linux: InstallShape = {
  platform: "linux",
  execPath: "/home/u/.local/bin/nimbus",
  appImage: undefined,
  home: "/home/u",
  localAppData: undefined,
};
const windows: InstallShape = {
  platform: "win32",
  execPath: String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\bin\nimbus.exe`,
  appImage: undefined,
  home: String.raw`C:\Users\u`,
  localAppData: String.raw`C:\Users\u\AppData\Local`,
};

describe("isScriptInstall", () => {
  test("is true where install.sh and install.ps1 install", () => {
    expect(isScriptInstall(linux)).toBe(true);
    expect(isScriptInstall({ ...linux, home: "/home/u/" })).toBe(true);
    expect(isScriptInstall(windows)).toBe(true);
  });

  test("compares Windows paths case-insensitively", () => {
    expect(
      isScriptInstall({
        ...windows,
        execPath: String.raw`c:\users\U\appdata\local\programs\nimbus\BIN\nimbus.exe`,
      }),
    ).toBe(true);
  });

  test("is false for an AppImage, another directory, and Windows without LOCALAPPDATA", () => {
    expect(isScriptInstall({ ...linux, appImage: "/home/u/Nimbus.AppImage" })).toBe(false);
    expect(isScriptInstall({ ...linux, execPath: "/usr/lib/nimbus/nimbus" })).toBe(false);
    expect(isScriptInstall({ ...linux, execPath: "/home/u/.local/bin/sub/nimbus" })).toBe(false);
    expect(isScriptInstall({ ...windows, localAppData: undefined })).toBe(false);
    expect(isScriptInstall({ ...windows, localAppData: "" })).toBe(false);
  });

  test("names the install directory and the CLI the script installs", () => {
    expect(scriptInstallDir(linux)).toBe("/home/u/.local/bin");
    expect(installedCliPath(linux)).toBe("/home/u/.local/bin/nimbus");
    expect(installedCliPath(windows)).toBe(
      String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\bin\nimbus.exe`,
    );
    expect(scriptInstallDir({ ...linux, home: "" })).toBeUndefined();
  });
});

describe("readMsiInstalledMarker", () => {
  const out =
    (stdout: string, status = 0) =>
    () => ({ status, stdout });

  test("is true only for installed = 1 on Windows", () => {
    expect(readMsiInstalledMarker("win32", out("    installed    REG_DWORD    0x1\n"))).toBe(true);
    expect(readMsiInstalledMarker("win32", out("    installed    REG_DWORD    0x0\n"))).toBe(false);
    expect(readMsiInstalledMarker("win32", out("", 1))).toBe(false);
    expect(readMsiInstalledMarker("linux", out("    installed    REG_DWORD    0x1\n"))).toBe(false);
    expect(
      readMsiInstalledMarker("win32", () => {
        throw new Error("no reg.exe");
      }),
    ).toBe(false);
  });
});

describe("installedCliPath and the real registry query", () => {
  test("no install directory, no CLI path", () => {
    expect(installedCliPath({ ...linux, home: "" })).toBeUndefined();
  });

  test("the default query runs reg.exe from SystemRoot, windir or C:\\Windows, and a failure reads as no marker", () => {
    const saved = { SystemRoot: process.env["SystemRoot"], windir: process.env["windir"] };
    try {
      // A root with no reg.exe: the query fails, and that is "no MSI", never an error.
      process.env["SystemRoot"] = "/nonexistent-nimbus-root";
      expect(readMsiInstalledMarker("win32")).toBe(false);
      delete process.env["SystemRoot"];
      process.env["windir"] = "/nonexistent-nimbus-windir";
      expect(readMsiInstalledMarker("win32")).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(typeof readMsiInstalledMarker()).toBe("boolean");
  });
});
