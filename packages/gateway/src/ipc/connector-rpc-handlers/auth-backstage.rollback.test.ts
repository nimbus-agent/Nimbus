import { expect, test } from "bun:test";

import type { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

function ctxWith(store: Map<string, string>, failKey: string): ConnectorRpcHandlerContext {
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: async (k, v) => {
      if (k === failKey) throw new Error("secret-tool failed");
      store.set(k, v);
    },
    delete: async (k) => {
      store.delete(k);
    },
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
