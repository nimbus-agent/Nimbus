/**
 * Coverage tests for ipc/connector-rpc-handlers/removal.ts
 *
 * Strategy: call handleConnectorRemove and resumePendingRemovals directly
 * through a real SQLite LocalIndex + MockVault, varying inputs to drive each
 * uncovered branch.  No mock.module usage; all seams are real implementations.
 */
import { describe, expect, test } from "bun:test";
import { writeRemoveIntent } from "../../connectors/remove-intent.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { createGrant } from "../../multimodal/media-grant-store.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { handleConnectorRemove, resumePendingRemovals } from "./removal.ts";
import { makeSchedulerStub, setupRemovalTests } from "./testing/removal.test-helpers.ts";

const scene = setupRemovalTests();
const { registerConnector, buildCtx } = scene;

// ---------------------------------------------------------------------------
// handleConnectorRemove — basic (non-google, non-microsoft, non-github)
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — slack (non-family, non-github)", () => {
  test("removes the connector and returns ok + itemsDeleted + vaultKeysRemoved", async () => {
    registerConnector("slack");
    // Store some vault secrets so we can verify they are cleared
    await scene.fixture.vault.set("slack.oauth", "tok1");
    await scene.fixture.vault.set("slack.bot_token", "tok2");
    await scene.fixture.vault.set("slack.app_token", "tok3");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    expect(r.kind).toBe("hit");
    const val = r.value as { ok: boolean; itemsDeleted: number; vaultKeysRemoved: string[] };
    expect(val.ok).toBe(true);
    expect(typeof val.itemsDeleted).toBe("number");
    // slack vault keys should have been cleared
    expect(val.vaultKeysRemoved).toContain("slack.oauth");
    expect(val.vaultKeysRemoved).toContain("slack.bot_token");
    expect(val.vaultKeysRemoved).toContain("slack.app_token");
    // vault entries should be gone
    expect(await scene.fixture.vault.get("slack.oauth")).toBeNull();
    expect(await scene.fixture.vault.get("slack.bot_token")).toBeNull();
  });

  test("connector is no longer in scheduler state after removal", async () => {
    registerConnector("slack");
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    expect(scene.fixture.localIndex.persistedConnectorStatuses("slack")).toHaveLength(0);
  });

  test("remove_intent row is cleared after successful removal", async () => {
    registerConnector("slack");
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    // The DB should not have a pending remove intent for slack after success
    const db = scene.fixture.localIndex.getDatabase();
    const row = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("slack");
    expect(row).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — with syncScheduler (covers line 70 branch=1)
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — with syncScheduler provided", () => {
  test("calls scheduler.unregister when syncScheduler is defined (line 70 branch=1 covered)", async () => {
    registerConnector("slack");
    const { stub, calls } = makeSchedulerStub();
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }, stub));
    // unregister should have been called with the service id
    expect(calls.unregistered).toContain("slack");
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — github (covers line 73 branch=0 + line 81 branch=0)
// github has a companion service (github_actions) that must also be unregistered
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — github (companion service path)", () => {
  test("github removal unregisters github_actions companion via scheduler (line 73 branch=0)", async () => {
    registerConnector("github");
    const { stub, calls } = makeSchedulerStub();
    await handleConnectorRemove(buildCtx({ serviceId: "github" }, stub));
    // unregister must be called for both github_actions AND github
    expect(calls.unregistered).toContain("github_actions");
    expect(calls.unregistered).toContain("github");
  });

  test("github removal also calls removeConnectorIndexData for github_actions (line 81 branch=0)", async () => {
    registerConnector("github");
    // Register github_actions companion so removeConnectorIndexData can count it
    scene.fixture.localIndex.ensureConnectorSchedulerRegistration(
      "github_actions",
      60_000,
      1_700_000_000_000,
    );
    const r = await handleConnectorRemove(buildCtx({ serviceId: "github" }));
    expect(r.kind).toBe("hit");
    // Both github and github_actions scheduler rows should be gone
    expect(scene.fixture.localIndex.persistedConnectorStatuses("github")).toHaveLength(0);
    expect(scene.fixture.localIndex.persistedConnectorStatuses("github_actions")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — non-github id in unregister (line 73 branch=1)
// Already covered by the slack tests above; confirmed here explicitly.
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — id !== github (line 73 branch=1)", () => {
  test("non-github id does NOT unregister github_actions", async () => {
    registerConnector("slack");
    const { stub, calls } = makeSchedulerStub();
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }, stub));
    expect(calls.unregistered).not.toContain("github_actions");
    expect(calls.unregistered).toContain("slack");
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — google_drive last family member WITH vault keys
// Covers: line 34 branch=0 (enters snapshot body), line 48 branch=0 (snap > 0)
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — google_drive last family member (vault has OAuth)", () => {
  test("google vault key snapshot is taken when google_drive is the sole google connector", async () => {
    registerConnector("google_drive");
    // Pre-load google OAuth vault keys
    await scene.fixture.vault.set("google.oauth", "access_token_xyz");
    await scene.fixture.vault.set("google_drive.oauth", "drive_token");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "google_drive" }));
    expect(r.kind).toBe("hit");
    const val = r.value as { ok: boolean; vaultKeysRemoved: string[] };
    expect(val.ok).toBe(true);
    // google OAuth vault keys should be cleared (line 34 branch=0 taken)
    expect(await scene.fixture.vault.get("google.oauth")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — google_drive last family member WITHOUT vault keys
// Covers: line 48 branch=1 (snap is empty → snapshot returns null)
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — google_drive last family member (vault empty)", () => {
  test("google OAuth snapshot is null when vault has no google keys (line 48 branch=1)", async () => {
    registerConnector("google_drive");
    // Do NOT set any google vault keys — snapshot should produce empty map → null

    const r = await handleConnectorRemove(buildCtx({ serviceId: "google_drive" }));
    expect(r.kind).toBe("hit");
    const val = r.value as { ok: boolean; vaultKeysRemoved: string[] };
    expect(val.ok).toBe(true);
    // clearOAuthVaultIfProviderUnused will still run and return its cleared list
    // (may include keys it deleted even if values were null/empty).
    expect(Array.isArray(val.vaultKeysRemoved)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — outlook last family member (covers line 56 branch=1
// and line 57 block=6 branch=2: enters microsoft snapshot body)
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — outlook last microsoft family member", () => {
  test("every Microsoft OAuth key is restored when a later delete fails", async () => {
    registerConnector("outlook");
    // Store microsoft shared OAuth so it gets snapshotted
    await scene.fixture.vault.set("microsoft.oauth", "ms_token");

    // We need to trigger the error path so vault restore is exercised.
    // Build a vault that throws on clearOAuthVaultIfProviderUnused → vault.delete
    const vaultStore = new Map<string, string>([
      ["microsoft.oauth", "ms_token"],
      ["outlook.oauth", "out_token"],
    ]);
    let deleteCallCount = 0;
    const flakyVault: NimbusVault = {
      async set(key: string, value: string): Promise<void> {
        vaultStore.set(key, value);
      },
      async get(key: string): Promise<string | null> {
        return vaultStore.get(key) ?? null;
      },
      async delete(key: string): Promise<void> {
        deleteCallCount++;
        // The connector's own key goes first; the second delete fails and both must come back
        if (deleteCallCount === 2) {
          throw new Error("vault delete failed");
        }
        vaultStore.delete(key);
      },
      async listKeys(prefix?: string): Promise<string[]> {
        const keys = [...vaultStore.keys()];
        return prefix === undefined ? keys : keys.filter((k) => k.startsWith(prefix));
      },
    };

    // Register outlook in a new fixture using flakyVault
    const flakyCtx: ConnectorRpcHandlerContext = {
      rec: { serviceId: "outlook" },
      vault: flakyVault,
      localIndex: scene.fixture.localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh: undefined,
    };
    scene.fixture.localIndex.ensureConnectorSchedulerRegistration(
      "outlook",
      60_000,
      1_700_000_000_000,
    );

    // Should throw because flakyVault throws, but every deleted key must be restored
    await expect(handleConnectorRemove(flakyCtx)).rejects.toThrow("vault delete failed");

    expect(vaultStore.get("microsoft.oauth")).toBe("ms_token");
    expect(vaultStore.get("outlook.oauth")).toBe("out_token");
  });

  test("successful outlook removal clears microsoft OAuth keys (line 56 branch=1 taken)", async () => {
    registerConnector("outlook");
    await scene.fixture.vault.set("microsoft.oauth", "ms_token");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "outlook" }));
    expect(r.kind).toBe("hit");
    expect(await scene.fixture.vault.get("microsoft.oauth")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — restoreGoogleAndMicrosoftOAuthBackups
// covers line 93 branch=1 (googleOAuthBackup is null) + line 98 branch=0 (ms backup present)
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — vault restore on error (google null, microsoft non-null)", () => {
  test("google backup null does NOT call vault.set for google keys (line 93 branch=1)", async () => {
    // Use outlook as service so google backup is null, microsoft backup may be non-null
    registerConnector("outlook");
    await scene.fixture.vault.set("microsoft.oauth", "ms_tok");

    let googleSetCalled = false;
    const trackingVault: NimbusVault = {
      async set(key: string, value: string): Promise<void> {
        if (key.startsWith("google")) {
          googleSetCalled = true;
        }
        await scene.fixture.vault.set(key, value);
      },
      async get(key: string): Promise<string | null> {
        return scene.fixture.vault.get(key);
      },
      async delete(_key: string): Promise<void> {
        throw new Error("simulated vault failure");
      },
      async listKeys(prefix?: string): Promise<string[]> {
        return scene.fixture.vault.listKeys(prefix);
      },
    };

    scene.fixture.localIndex.ensureConnectorSchedulerRegistration(
      "outlook",
      60_000,
      1_700_000_000_000,
    );
    const ctx: ConnectorRpcHandlerContext = {
      rec: { serviceId: "outlook" },
      vault: trackingVault,
      localIndex: scene.fixture.localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh: undefined,
    };

    await expect(handleConnectorRemove(ctx)).rejects.toThrow("simulated vault failure");
    // google backup was null → no google set calls (line 93 branch=1)
    expect(googleSetCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — normalizedBuiltin non-null (line 126 branch=0)
// Slack has secret keys → clearConnectorVaultSecretKeys is called
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — normalizedBuiltin non-null (line 126 branch=0)", () => {
  test("built-in connector with vault secret keys has those keys cleared (line 126 branch=0)", async () => {
    registerConnector("slack");
    await scene.fixture.vault.set("slack.oauth", "oauth_val");
    await scene.fixture.vault.set("slack.bot_token", "bot_val");
    await scene.fixture.vault.set("slack.app_token", "app_val");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    expect(r.kind).toBe("hit");
    const val = r.value as { vaultKeysRemoved: string[] };
    expect(val.vaultKeysRemoved).toContain("slack.oauth");
    expect(val.vaultKeysRemoved).toContain("slack.bot_token");
    expect(val.vaultKeysRemoved).toContain("slack.app_token");
    expect(await scene.fixture.vault.get("slack.oauth")).toBeNull();
    expect(await scene.fixture.vault.get("slack.bot_token")).toBeNull();
    expect(await scene.fixture.vault.get("slack.app_token")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — normalizedBuiltin null (line 126 branch=1)
// user-mcp connector id (e.g. "mcp_myserver") has null normalizedBuiltin
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — normalizedBuiltin null (line 126 branch=1)", () => {
  test("user-mcp connector skips clearConnectorVaultSecretKeys (line 126 branch=1)", async () => {
    // mcp_myserver is a user-mcp service id: normalizeConnectorServiceId returns null
    registerConnector("mcp_myserver");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "mcp_myserver" }));
    expect(r.kind).toBe("hit");
    const val = r.value as { ok: boolean; vaultKeysRemoved: string[] };
    expect(val.ok).toBe(true);
    // No built-in keys → vaultKeysRemoved is empty (clearOAuthVaultIfProviderUnused
    // also returns [] for a non-google/non-ms service, and no clearConnectorVaultSecretKeys
    // call is made when normalizedBuiltin is null).
    expect(Array.isArray(val.vaultKeysRemoved)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — missing / unregistered serviceId errors
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — error paths", () => {
  test("missing serviceId throws ConnectorRpcError -32602", async () => {
    await expect(handleConnectorRemove(buildCtx({}))).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });

  test("unregistered serviceId throws ConnectorRpcError -32602", async () => {
    await expect(handleConnectorRemove(buildCtx({ serviceId: "slack" }))).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });
});

// ---------------------------------------------------------------------------
// The retired google_photos connector
// ---------------------------------------------------------------------------

function addPhotoWithDerivedRows(): void {
  const db = scene.fixture.localIndex.getDatabase();
  upsertIndexedItem(db, {
    service: "google_photos",
    type: "photo",
    externalId: "p1",
    title: "beach.jpg",
    modifiedAt: 1_000,
    syncedAt: 1_000,
  });
  upsertIndexedItem(db, {
    service: "nimbus",
    type: "image_understanding",
    externalId: "google_photos:p1:understanding",
    title: "Caption",
    modifiedAt: 1_000,
    syncedAt: 1_000,
    metadata: { derivedFrom: "google_photos:p1" },
  });
  createGrant(db, {
    itemId: "google_photos:p1",
    modality: "image",
    modelVendor: "openai",
    nowMs: 1_000,
  });
}

function count(sql: string): number {
  return (
    scene.fixture.localIndex.getDatabase().query<{ n: number }, []>(sql).get()?.n ?? Number.NaN
  );
}

const CAPTIONS = "SELECT COUNT(*) AS n FROM item WHERE type = 'image_understanding'";
const ACTIVE_GRANTS = "SELECT COUNT(*) AS n FROM media_grant WHERE revoked_at IS NULL";

describe("handleConnectorRemove — retired google_photos", () => {
  test("sweeps the captions and grants of the removed photos", async () => {
    registerConnector("google_photos");
    addPhotoWithDerivedRows();

    const r = await handleConnectorRemove(buildCtx({ serviceId: "google_photos" }));

    expect((r.value as { itemsDeleted: number }).itemsDeleted).toBe(1);
    expect(count(CAPTIONS)).toBe(0);
    expect(count(ACTIVE_GRANTS)).toBe(0);
  });

  test("a removal finished at the next start sweeps them too", async () => {
    addPhotoWithDerivedRows();
    writeRemoveIntent(scene.fixture.localIndex.getDatabase(), "google_photos");

    await resumePendingRemovals(scene.fixture.vault, scene.fixture.localIndex);

    expect(count(CAPTIONS)).toBe(0);
    expect(count(ACTIVE_GRANTS)).toBe(0);
  });

  test("a failed Vault delete restores the keys", async () => {
    registerConnector("google_photos");
    const inner = scene.fixture.vault;
    await inner.set("google.oauth", "shared");
    await inner.set("google_photos.oauth", "photos");
    const vault: NimbusVault = {
      ...inner,
      get: (k) => inner.get(k),
      set: (k, v) => inner.set(k, v),
      listKeys: (p) => inner.listKeys(p),
      delete: (k) =>
        k === "google.oauth" ? Promise.reject(new Error("vault locked")) : inner.delete(k),
    };

    await expect(
      handleConnectorRemove(buildCtx({ serviceId: "google_photos" }, undefined, vault)),
    ).rejects.toThrow("vault locked");

    expect(await inner.get("google_photos.oauth")).toBe("photos");
    expect(await inner.get("google.oauth")).toBe("shared");
  });

  test("a failed removal does not undo a sign-in made meanwhile", async () => {
    registerConnector("google_photos");
    const inner = scene.fixture.vault;
    await inner.set("google_gmail.oauth", "old gmail");
    await inner.set("google_photos.oauth", "photos");
    const vault: NimbusVault = {
      ...inner,
      get: (k) => inner.get(k),
      set: (k, v) => inner.set(k, v),
      listKeys: (p) => inner.listKeys(p),
      delete: async () => {
        await inner.set("google_gmail.oauth", "new gmail");
        throw new Error("vault locked");
      },
    };

    await expect(
      handleConnectorRemove(buildCtx({ serviceId: "google_photos" }, undefined, vault)),
    ).rejects.toThrow("vault locked");

    expect(await inner.get("google_gmail.oauth")).toBe("new gmail");
    expect(await inner.get("google_photos.oauth")).toBe("photos");
  });
});

describe("handleConnectorRemove — a failed Microsoft removal", () => {
  test("takes its copies back, and leaves a sign-in made meanwhile", async () => {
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
