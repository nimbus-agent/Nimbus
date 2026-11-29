import { describe, expect, it } from "bun:test";
import { readMsiInstalledMarker, resolveUpdateChannel } from "./update-channel.ts";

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
    expect(readMsiInstalledMarker("linux")).toBe(false);
    expect(readMsiInstalledMarker("darwin")).toBe(false);
  });
});
