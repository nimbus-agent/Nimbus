import { expect, test } from "bun:test";

import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { ensureGuardSalt, GUARD_FINGERPRINT_SALT } from "./guard-salt.ts";

function fakeVault(failSet = false): {
  vault: NimbusVault;
  sets: number;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const state = { vault: {} as NimbusVault, sets: 0, store };
  state.vault = {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => {
      if (failSet) throw new Error("vault down");
      state.sets += 1;
      store.set(k, v);
    },
    delete: async (k) => {
      store.delete(k);
    },
    listKeys: async () => [...store.keys()],
  };
  return state;
}

test("a missing salt is created once and then reused", async () => {
  const f = fakeVault();
  const a = await ensureGuardSalt(f.vault);
  const b = await ensureGuardSalt(f.vault);
  expect(a.length).toBe(32);
  expect(b).toEqual(a);
  expect(f.sets).toBe(1);
});

test("an invalid stored salt is replaced", async () => {
  const f = fakeVault();
  f.store.set(GUARD_FINGERPRINT_SALT, "short");
  const a = await ensureGuardSalt(f.vault);
  expect(a.length).toBe(32);
  expect(Buffer.from(f.store.get(GUARD_FINGERPRINT_SALT) ?? "", "base64")).toEqual(Buffer.from(a));
});

test("a failed vault write throws", async () => {
  const f = fakeVault(true);
  await expect(ensureGuardSalt(f.vault)).rejects.toThrow(GUARD_FINGERPRINT_SALT);
});
