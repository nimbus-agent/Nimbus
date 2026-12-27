/** `connector remove` of a Microsoft connector: what it reads, and what a failed one puts back. */
import { describe, expect, test } from "bun:test";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { handleConnectorRemove } from "./removal.ts";
import { setupRemovalTests } from "./testing/removal.test-helpers.ts";

const scene = setupRemovalTests();
const { registerConnector, buildCtx } = scene;

describe("removing a Microsoft connector", () => {
  test("a key this build cannot read is never read", async () => {
    registerConnector("onedrive");
    const inner = scene.fixture.vault;
    const read: string[] = [];
    const vault: NimbusVault = {
      ...inner,
      get: async (k) => {
        read.push(k);
        return await inner.get(k);
      },
      set: (k, v) => inner.set(k, v),
      delete: (k) => inner.delete(k),
      listKeys: (p) => inner.listKeys(p),
      probeReadable: async (k) => (k === "teams.oauth" ? "unreadable" : "absent"),
    };
    await handleConnectorRemove(buildCtx({ serviceId: "onedrive" }, undefined, vault));
    expect(read).not.toContain("teams.oauth");
  });

  test("a failed removal takes its copies back, and leaves a sign-in made meanwhile", async () => {
    registerConnector("onedrive");
    const inner = scene.fixture.vault;
    const shared = JSON.stringify({ scopes: ["Files.Read.All", "Mail.Read", "Chat.Read"] });
    await inner.set("microsoft.oauth", shared);
    const copied: (string | null)[] = [];
    const vault: NimbusVault = {
      ...inner,
      get: (k) => inner.get(k),
      set: (k, v) => inner.set(k, v),
      listKeys: (p) => inner.listKeys(p),
      delete: async (k) => {
        if (copied.length > 0) return await inner.delete(k);
        copied.push(await inner.get("outlook.oauth"), await inner.get("teams.oauth"));
        await inner.set("outlook.oauth", "new outlook");
        throw new Error("vault locked");
      },
    };

    await expect(
      handleConnectorRemove(buildCtx({ serviceId: "onedrive" }, undefined, vault)),
    ).rejects.toThrow("vault locked");

    expect(copied).toEqual([shared, shared]);
    expect(await inner.get("microsoft.oauth")).toBe(shared);
    expect(await inner.get("outlook.oauth")).toBe("new outlook");
    expect(await inner.get("teams.oauth")).toBeNull();
    expect(await inner.get("onedrive.oauth")).toBeNull();
  });
});
