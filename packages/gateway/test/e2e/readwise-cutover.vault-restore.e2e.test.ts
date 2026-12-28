// The Readwise cutover e2e's Vault restore on its own: no gateway, no real Vault.

import { describe, expect, test } from "bun:test";
import {
  EXT_KEY,
  type HeldVault,
  LEGACY_KEY,
  restoreHeldKeys,
} from "./_fixtures/readwise-vault-restore.test-helpers.ts";

describe("restoreHeldKeys (the describes' Vault restore)", () => {
  function memoryVault(initial: Record<string, string>, failSetOn?: string) {
    const store = new Map(Object.entries(initial));
    const vault: HeldVault = {
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => {
        if (k === failSetOn) throw new Error("locked keychain");
        store.set(k, v);
      },
      delete: async (k) => {
        store.delete(k);
      },
    };
    return { store, vault };
  }

  test("restores recorded values, deletes keys recorded absent, never touches unrecorded keys", async () => {
    const { store, vault } = memoryVault({
      [LEGACY_KEY]: "e2e-readwise-token-seeded",
      [EXT_KEY]: "e2e-readwise-token-leftover",
      "other.token": "untouched",
    });
    await restoreHeldKeys(
      vault,
      new Map<string, string | null>([
        [LEGACY_KEY, "real-before"],
        [EXT_KEY, null],
      ]),
    );
    expect(Object.fromEntries(store)).toEqual({
      [LEGACY_KEY]: "real-before",
      "other.token": "untouched",
    });
  });

  test("with nothing recorded (setup failed before holdVault) it touches nothing", async () => {
    const { store, vault } = memoryVault({ [LEGACY_KEY]: "real-token" });
    await restoreHeldKeys(vault, new Map());
    expect(Object.fromEntries(store)).toEqual({ [LEGACY_KEY]: "real-token" });
  });

  test("a value that cannot be put back is reported by key name and fails the run", async () => {
    const { store, vault } = memoryVault({}, LEGACY_KEY);
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      await expect(
        restoreHeldKeys(
          vault,
          new Map<string, string | null>([
            [LEGACY_KEY, "real-secret-value"],
            [EXT_KEY, "real-ext-value"],
          ]),
        ),
      ).rejects.toThrow("locked keychain");
    } finally {
      console.error = original;
    }
    // The other key was still restored; the report names the key, never the value.
    expect(store.get(EXT_KEY)).toBe("real-ext-value");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(LEGACY_KEY);
    expect(errors[0]).not.toContain("real-secret-value");
  });
});
