import { describe, expect, test } from "bun:test";
import { PairingWindowController } from "../clips/pairing-window.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { dispatchClipRpc } from "./clip-rpc.ts";

function fakeVault(): NimbusVault {
  const store = new Map<string, string>();
  return {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => void store.set(k, v),
    delete: async (k) => void store.delete(k),
    listKeys: async () => [...store.keys()],
  };
}

function deps() {
  return {
    pairing: new PairingWindowController({ nowMs: () => 1000, genCode: () => "654321" }),
    vault: fakeVault(),
    briefsEnabled: false,
  };
}

describe("dispatchClipRpc clip.pair labels", () => {
  test("clip.pair refuses an ipc:-prefixed label and opens no pairing window", async () => {
    // `ipc:` is the reserved egress source_id prefix for IPC callers (items.fetch); a window must
    // never open for a label `addApiToken` would refuse to mint at confirm time.
    const d = deps();
    await expect(dispatchClipRpc("clip.pair", { label: "ipc:x" }, d)).rejects.toThrow(/ipc:/);
    expect(d.pairing.isOpen()).toBe(false);
  });

  test("clip.pair still opens a window for the label browser", async () => {
    const d = deps();
    const out = await dispatchClipRpc("clip.pair", { label: "browser" }, d);
    expect(out).toMatchObject({ kind: "hit", value: { label: "browser" } });
    expect(d.pairing.isOpen()).toBe(true);
  });
});
