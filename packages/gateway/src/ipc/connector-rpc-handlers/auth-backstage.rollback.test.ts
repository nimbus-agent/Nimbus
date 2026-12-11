import { expect, test } from "bun:test";

import type { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

/** The most Vault writes and deletes that were ever in flight at once. */
type WriteOverlap = { now: number; max: number };

function ctxWith(
  store: Map<string, string>,
  failKey: string,
  overlap: WriteOverlap = { now: 0, max: 0 },
): ConnectorRpcHandlerContext {
  // Each write yields once while in flight, as a real keychain write does, so two writes started
  // together are both counted.
  const tracked = async (apply: () => void): Promise<void> => {
    overlap.now += 1;
    overlap.max = Math.max(overlap.max, overlap.now);
    try {
      await Promise.resolve();
      apply();
    } finally {
      overlap.now -= 1;
    }
  };
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: (k, v) =>
      tracked(() => {
        if (k === failKey) throw new Error("secret-tool failed");
        store.set(k, v);
      }),
    delete: (k) =>
      tracked(() => {
        store.delete(k);
      }),
  };
  return {
    rec: { service: "backstage", apiBaseUrl: "https://new.example", token: "new-tok" },
    vault,
    localIndex: {
      ensureConnectorSchedulerRegistration: () => {},
      markConnectorReauthenticated: () => {},
    } as unknown as LocalIndex,
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: undefined,
    runCredentialProbe: async () => ({ kind: "valid" }),
    appendProbeEgress: () => {},
  };
}

test("a failed token write restores the previous base URL, so the old token never meets a new host", async () => {
  const store = new Map([
    ["backstage.base_url", "https://old.example"],
    ["backstage.token", "old-tok"],
  ]);
  await expect(handleConnectorAuth(ctxWith(store, "backstage.token"))).rejects.toThrow(
    /secret-tool failed/,
  );
  expect(Object.fromEntries(store)).toEqual({
    "backstage.base_url": "https://old.example",
    "backstage.token": "old-tok",
  });
});

test("on a first auth, a failed token write leaves no half-stored pair", async () => {
  const store = new Map<string, string>();
  await expect(handleConnectorAuth(ctxWith(store, "backstage.token"))).rejects.toThrow();
  expect(store.size).toBe(0);
});

test("the rollback restores one key at a time, so two writes never race on macOS's shared key index", async () => {
  const store = new Map([
    ["backstage.base_url", "https://old.example"],
    ["backstage.token", "old-tok"],
  ]);
  const overlap: WriteOverlap = { now: 0, max: 0 };
  await expect(handleConnectorAuth(ctxWith(store, "backstage.token", overlap))).rejects.toThrow();
  expect(overlap.max).toBe(1);
});
