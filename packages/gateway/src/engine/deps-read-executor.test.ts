// I66 (U3a): the GitHub-base check the deps reader refuses on is read from the Vault on every call and is true only
// for github.com (no `github.api_base`); GHES, an invalid base and a Vault read error are all false.
import { describe, expect, test } from "bun:test";
import type { NimbusVault } from "../vault/index.ts";
import { githubIsDotcomFromVault } from "./deps-read-executor.ts";

function vaultWith(get: (key: string) => Promise<string | null>): {
  vault: NimbusVault;
  asked: string[];
} {
  const asked: string[] = [];
  const vault = {
    get: async (key: string) => {
      asked.push(key);
      return get(key);
    },
  } as unknown as NimbusVault;
  return { vault, asked };
}

describe("githubIsDotcomFromVault", () => {
  test("no github.api_base: github.com", async () => {
    const { vault, asked } = vaultWith(async () => null);
    expect(await githubIsDotcomFromVault(vault)()).toBe(true);
    expect(asked).toEqual(["github.api_base"]);
  });

  test("a GHES base: refused", async () => {
    const { vault } = vaultWith(async () => "https://ghe.example.com/api/v3");
    expect(await githubIsDotcomFromVault(vault)()).toBe(false);
  });

  test("an invalid base: refused (fail closed)", async () => {
    for (const raw of [
      "not a url",
      "http://ghe.example.com/api/v3",
      "https://user:pw@ghe.example.com",
    ]) {
      const { vault } = vaultWith(async () => raw);
      expect(await githubIsDotcomFromVault(vault)(), raw).toBe(false);
    }
  });

  test("a Vault read error: refused", async () => {
    const { vault } = vaultWith(async () => {
      throw new Error("locked");
    });
    expect(await githubIsDotcomFromVault(vault)()).toBe(false);
  });

  test("read on every call, so a base set after boot is seen", async () => {
    let raw: string | null = null;
    const { vault, asked } = vaultWith(async () => raw);
    const check = githubIsDotcomFromVault(vault);
    expect(await check()).toBe(true);
    raw = "https://ghe.example.com/api/v3";
    expect(await check()).toBe(false);
    expect(asked).toHaveLength(2);
  });
});
