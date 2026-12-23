import { describe, expect, test } from "bun:test";
import type { NimbusVault } from "../vault/index.ts";
import { githubIsDotcomFromVault } from "./deps-read-executor.ts";

const vaultReading = (read: () => Promise<string | null>): NimbusVault =>
  ({ get: read }) as unknown as NimbusVault;

describe("githubIsDotcomFromVault", () => {
  test("is true only when no API base names another host", async () => {
    expect(await githubIsDotcomFromVault(vaultReading(async () => null))()).toBe(true);
    expect(
      await githubIsDotcomFromVault(vaultReading(async () => "https://ghe.example.com/api/v3"))(),
    ).toBe(false);
    expect(await githubIsDotcomFromVault(vaultReading(async () => "not a url"))()).toBe(false);
  });

  test("a Vault that cannot be read fails closed", async () => {
    const failing = vaultReading(async () => {
      throw new Error("locked");
    });
    expect(await githubIsDotcomFromVault(failing)()).toBe(false);
  });

  test("an address that is stored but was not returned is not github.com (macOS after a rebuild)", async () => {
    const answers = { absent: true, readable: false, unreadable: false, locked: false } as const;
    for (const [probe, dotcom] of Object.entries(answers)) {
      const vault = { get: async () => null, probeReadable: async () => probe };
      const check = githubIsDotcomFromVault(vault as unknown as NimbusVault);
      expect(await check()).toBe(dotcom);
    }
  });
});
