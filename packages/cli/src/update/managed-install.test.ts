import { describe, expect, test } from "bun:test";
import { managedInstall } from "./managed-install.ts";

const all = () => true;

describe("managedInstall", () => {
  test.each(["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"])(
    "Homebrew under %s",
    (prefix) => {
      expect(managedInstall("darwin", `${prefix}/Cellar/nimbus/12.30.0/bin/nimbus`, all)).toEqual({
        manager: "homebrew",
        program: `${prefix}/bin/brew`,
        cli: `${prefix}/bin/nimbus`,
      });
    },
  );

  test("Scoop, by the version folder or by current, wherever its root is", () => {
    for (const folder of ["12.30.0", "current"]) {
      expect(
        managedInstall(
          "win32",
          ["D:", "Scoop", "apps", "nimbus", folder, "nimbus.exe"].join("\\"),
          all,
        ),
      ).toEqual({
        manager: "scoop",
        program: String.raw`D:\Scoop\apps\scoop\current\bin\scoop.ps1`,
        cli: String.raw`D:\Scoop\apps\nimbus\current\nimbus.exe`,
      });
    }
  });

  test("another layout, another package or a missing manager is left to the printed command", () => {
    expect(managedInstall("linux", "/home/o/.local/bin/nimbus", all)).toBeUndefined();
    expect(managedInstall("linux", "/opt/homebrew/Cellar/other/1/bin/nimbus", all)).toBeUndefined();
    expect(
      managedInstall("win32", String.raw`C:\scoop\apps\other\1\nimbus.exe`, all),
    ).toBeUndefined();
    const path = "/opt/homebrew/Cellar/nimbus/1.0.0/bin/nimbus";
    expect(managedInstall("darwin", path, (p) => !p.endsWith("/brew"))).toBeUndefined();
  });
});
