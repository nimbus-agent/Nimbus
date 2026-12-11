import { describe, expect, it } from "bun:test";
import { resolveUpdateChannel } from "./update-channel.ts";

describe("resolveUpdateChannel", () => {
  it("answers package-manager channels locally", () => {
    expect(resolveUpdateChannel(() => "homebrew")).toBe("homebrew");
    expect(resolveUpdateChannel(() => "winget")).toBe("winget");
    expect(resolveUpdateChannel(() => "scoop")).toBe("scoop");
  });

  it("answers the desktop channel locally: the desktop app's updater owns it", () => {
    expect(resolveUpdateChannel(() => "desktop")).toBe("desktop");
  });

  it("defers msi to the gateway, which checks the MSI's registry marker", () => {
    // A stale per-user NIMBUS_DISTRIBUTION_CHANNEL=msi after an install.ps1 install must not stop
    // the GitHub check; the gateway refuses with the MSI hint when the MSI really is the install.
    expect(resolveUpdateChannel(() => "msi")).toBeNull();
  });

  it("a plain install asks the gateway", () => {
    expect(resolveUpdateChannel(() => null)).toBeNull();
  });

  it("uses the SDK resolver by default", () => {
    const saved = process.env["NIMBUS_DISTRIBUTION_CHANNEL"];
    try {
      process.env["NIMBUS_DISTRIBUTION_CHANNEL"] = "msi";
      expect(resolveUpdateChannel()).toBeNull();
    } finally {
      if (saved === undefined) delete process.env["NIMBUS_DISTRIBUTION_CHANNEL"];
      else process.env["NIMBUS_DISTRIBUTION_CHANNEL"] = saved;
    }
  });
});
