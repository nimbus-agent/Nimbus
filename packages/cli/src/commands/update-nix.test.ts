import { describe, expect, it } from "bun:test";

import { manualUpdateLine } from "./update.ts";

// Phase 9 slice 7c-2: a copy in the Nix store is Nix's to update.
describe("manualUpdateLine for a Nix install", () => {
  it("names nix profile upgrade and never says to replace files in the store", () => {
    const line = manualUpdateLine({
      platform: "linux",
      execPath: "/nix/store/abc123-nimbus-12.6.0/libexec/nimbus/nimbus",
      appImage: undefined,
      home: "/home/u",
      localAppData: undefined,
    });
    expect(line).toContain("nix profile upgrade nimbus");
    expect(line).toContain("which Nix owns");
    expect(line).not.toContain("replace every file");
  });

  it("does not claim a path that only mentions nix", () => {
    const line = manualUpdateLine({
      platform: "linux",
      execPath: "/home/u/nix/store/nimbus",
      appImage: undefined,
      home: "/home/u",
      localAppData: undefined,
    });
    expect(line).not.toContain("nix profile upgrade");
  });
});
