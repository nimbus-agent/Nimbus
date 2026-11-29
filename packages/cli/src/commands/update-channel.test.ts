import { describe, expect, it } from "bun:test";
import { readMsiInstalledMarker, regExePath, resolveUpdateChannel } from "./update-channel.ts";

describe("resolveUpdateChannel", () => {
  it("honours msi when the MSI's registry marker corroborates it", () => {
    expect(resolveUpdateChannel({ resolve: () => "msi", msiInstalled: () => true })).toBe("msi");
  });

  it("ignores a stale msi env marker with no MSI install behind it (install.ps1 after an old MSI)", () => {
    expect(resolveUpdateChannel({ resolve: () => "msi", msiInstalled: () => false })).toBeNull();
  });

  it("does not consult the registry for any other channel", () => {
    let probed = 0;
    const msiInstalled = (): boolean => {
      probed += 1;
      return false;
    };
    expect(resolveUpdateChannel({ resolve: () => "homebrew", msiInstalled })).toBe("homebrew");
    expect(resolveUpdateChannel({ resolve: () => "winget", msiInstalled })).toBe("winget");
    expect(resolveUpdateChannel({ resolve: () => null, msiInstalled })).toBeNull();
    expect(probed).toBe(0);
  });
});

describe("readMsiInstalledMarker", () => {
  it("is false off Windows without spawning anything", () => {
    let calls = 0;
    const regQuery = () => {
      calls += 1;
      return { status: 0, stdout: "" };
    };
    expect(readMsiInstalledMarker("linux", regQuery)).toBe(false);
    expect(readMsiInstalledMarker("darwin", regQuery)).toBe(false);
    expect(calls).toBe(0);
  });

  it("on Windows reads the MSI's installed=1 DWORD, and only that", () => {
    const out = (status: number | null, stdout: string) => () => ({ status, stdout });
    const yes = "\r\nHKEY_CURRENT_USER\\Software\\Nimbus\r\n    installed    REG_DWORD    0x1\r\n";
    expect(readMsiInstalledMarker("win32", out(0, yes))).toBe(true);
    expect(readMsiInstalledMarker("win32", out(0, yes.replace("0x1", "0x0")))).toBe(false);
    expect(readMsiInstalledMarker("win32", out(1, ""))).toBe(false); // key absent
    expect(readMsiInstalledMarker("win32", out(null, ""))).toBe(false); // reg could not run
    const throws = () => {
      throw new Error("spawn failed");
    };
    expect(readMsiInstalledMarker("win32", throws)).toBe(false);
  });

  it("asks reg for exactly the MSI's key and value", () => {
    let seen: readonly string[] = [];
    readMsiInstalledMarker("win32", (args) => {
      seen = args;
      return { status: 1, stdout: "" };
    });
    expect(seen).toEqual(["query", String.raw`HKCU\Software\Nimbus`, "/v", "installed"]);
  });

  it("the real reg runner never throws, wherever it runs", () => {
    // Linux/macOS have no `reg` (status null → false); on Windows the answer depends on whether an
    // old MSI left its key behind (a developer machine may have one), so only the shape is pinned.
    expect(typeof readMsiInstalledMarker("win32")).toBe("boolean");
  });
});

describe("regExePath", () => {
  it("is reg.exe under SystemRoot, then windir, then C:\\Windows — never a bare PATH name", () => {
    expect(regExePath({ SystemRoot: String.raw`C:\Windows` })).toBe(
      String.raw`C:\Windows\System32\reg.exe`,
    );
    expect(regExePath({ windir: String.raw`D:\Win` })).toBe(String.raw`D:\Win\System32\reg.exe`);
    expect(regExePath({})).toBe(String.raw`C:\Windows\System32\reg.exe`);
  });
});

describe("resolveUpdateChannel defaults", () => {
  it("falls back to the real resolver and registry probe when nothing is injected", () => {
    const saved = process.env["NIMBUS_DISTRIBUTION_CHANNEL"];
    try {
      process.env["NIMBUS_DISTRIBUTION_CHANNEL"] = "msi";
      // No MSI key on a CI runner, so a lone env marker is ignored.
      expect(resolveUpdateChannel({ msiInstalled: () => false })).toBeNull();
      expect(resolveUpdateChannel({ resolve: () => "msi" })).toBe(
        readMsiInstalledMarker() ? "msi" : null,
      );
    } finally {
      if (saved === undefined) delete process.env["NIMBUS_DISTRIBUTION_CHANNEL"];
      else process.env["NIMBUS_DISTRIBUTION_CHANNEL"] = saved;
    }
  });
});
