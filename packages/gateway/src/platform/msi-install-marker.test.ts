import { describe, expect, test } from "bun:test";

import { readMsiInstalledMarker, regExePath } from "./msi-install-marker.ts";

describe("readMsiInstalledMarker (gateway copy of the CLI rule)", () => {
  test("off Windows it is false and never runs reg", () => {
    let calls = 0;
    const regQuery = () => {
      calls += 1;
      return { status: 0, stdout: "" };
    };
    expect(readMsiInstalledMarker("linux", regQuery)).toBe(false);
    expect(readMsiInstalledMarker("darwin", regQuery)).toBe(false);
    expect(calls).toBe(0);
  });

  test("on Windows only installed = 0x1 counts; every failure reads as false", () => {
    const answer = (status: number | null, stdout: string) => () => ({ status, stdout });
    const yes = "\r\nHKEY_CURRENT_USER\\Software\\Nimbus\r\n    installed    REG_DWORD    0x1\r\n";
    expect(readMsiInstalledMarker("win32", answer(0, yes))).toBe(true);
    expect(readMsiInstalledMarker("win32", answer(0, yes.replace("0x1", "0x0")))).toBe(false);
    expect(readMsiInstalledMarker("win32", answer(1, ""))).toBe(false);
    expect(readMsiInstalledMarker("win32", answer(null, ""))).toBe(false);
    expect(
      readMsiInstalledMarker("win32", () => {
        throw new Error("spawn failed");
      }),
    ).toBe(false);
  });

  test("queries exactly the MSI's key and value", () => {
    let seen: readonly string[] = [];
    readMsiInstalledMarker("win32", (args) => {
      seen = args;
      return { status: 1, stdout: "" };
    });
    expect(seen).toEqual(["query", String.raw`HKCU\Software\Nimbus`, "/v", "installed"]);
  });

  test("the real reg runner returns a boolean on every platform", () => {
    expect(typeof readMsiInstalledMarker("win32")).toBe("boolean");
  });

  test("reg.exe resolves under SystemRoot, then windir, then C:\\Windows", () => {
    expect(regExePath({ SystemRoot: String.raw`C:\Windows` })).toBe(
      String.raw`C:\Windows\System32\reg.exe`,
    );
    expect(regExePath({ windir: String.raw`D:\Win` })).toBe(String.raw`D:\Win\System32\reg.exe`);
    expect(regExePath({})).toBe(String.raw`C:\Windows\System32\reg.exe`);
  });
});
