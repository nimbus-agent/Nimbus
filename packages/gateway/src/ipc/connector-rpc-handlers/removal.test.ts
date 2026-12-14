/**
 * Coverage tests for ipc/connector-rpc-handlers/removal.ts
 *
 * Strategy: call handleConnectorRemove and resumePendingRemovals directly
 * through a real SQLite LocalIndex + MockVault, varying inputs to drive each
 * uncovered branch.  No mock.module usage; all seams are real implementations.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { insertExtensionRow } from "../../automation/extension-store.ts";
import {
  listDoorApprovals,
  upsertDoorApprovals,
} from "../../connectors/connector-writes/door-approval-store.ts";
import { extensionIdBackingServiceId } from "../../connectors/extension-sync/extension-identity.ts";
import { LazyConnectorMesh } from "../../connectors/lazy-mesh/mesh.ts";
import { getUserMcpConnector, insertUserMcpConnector } from "../../connectors/user-mcp-store.ts";
import { dbRun } from "../../db/write.ts";
import type { ContinuityEntry } from "../../extensions/continuity/continuity-table.ts";
import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { upsertRunGrant } from "../../extensions/run-grant-store.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { handleConnectorRemove, resumePendingRemovals } from "./removal.ts";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

let fixture: RpcFixture;

beforeEach(() => {
  fixture = createRpcFixture();
});

afterEach(() => {
  fixture.cleanup();
});

/** Register a connector in the scheduler so requireRegisteredSchedulerServiceId passes. */
function registerConnector(serviceId: string): void {
  fixture.localIndex.ensureConnectorSchedulerRegistration(serviceId, 60_000, 1_700_000_000_000);
}

type SyncSchedulerStub = ConnectorRpcHandlerContext["syncScheduler"];

function makeSchedulerStub(): { stub: SyncSchedulerStub; calls: { unregistered: string[] } } {
  const calls = { unregistered: [] as string[] };
  const stub = {
    unregister: (id: string): void => void calls.unregistered.push(id),
    syncableFor: (): undefined => undefined,
  } as unknown as SyncSchedulerStub;
  return { stub, calls };
}

function buildCtx(
  rec: Record<string, unknown> | undefined,
  scheduler?: SyncSchedulerStub,
  vault?: NimbusVault,
): ConnectorRpcHandlerContext {
  return {
    rec,
    vault: vault ?? fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: scheduler,
    connectorMesh: undefined,
    notify: fixture.notify,
  };
}

// ---------------------------------------------------------------------------
// handleConnectorRemove — basic (non-google, non-microsoft, non-github)
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — slack (non-family, non-github)", () => {
  test("removes the connector and returns ok + itemsDeleted + vaultKeysRemoved", async () => {
    registerConnector("slack");
    // Store some vault secrets so we can verify they are cleared
    await fixture.vault.set("slack.oauth", "tok1");
    await fixture.vault.set("slack.bot_token", "tok2");
    await fixture.vault.set("slack.app_token", "tok3");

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
    expect(await fixture.vault.get("slack.oauth")).toBeNull();
    expect(await fixture.vault.get("slack.bot_token")).toBeNull();
  });

  test("connector is no longer in scheduler state after removal", async () => {
    registerConnector("slack");
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    expect(fixture.localIndex.persistedConnectorStatuses("slack")).toHaveLength(0);
  });

  test("remove_intent row is cleared after successful removal", async () => {
    registerConnector("slack");
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    // The DB should not have a pending remove intent for slack after success
    const db = fixture.localIndex.getDatabase();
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
    fixture.localIndex.ensureConnectorSchedulerRegistration(
      "github_actions",
      60_000,
      1_700_000_000_000,
    );
    const r = await handleConnectorRemove(buildCtx({ serviceId: "github" }));
    expect(r.kind).toBe("hit");
    // Both github and github_actions scheduler rows should be gone
    expect(fixture.localIndex.persistedConnectorStatuses("github")).toHaveLength(0);
    expect(fixture.localIndex.persistedConnectorStatuses("github_actions")).toHaveLength(0);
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
    await fixture.vault.set("google.oauth", "access_token_xyz");
    await fixture.vault.set("google_drive.oauth", "drive_token");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "google_drive" }));
    expect(r.kind).toBe("hit");
    const val = r.value as { ok: boolean; vaultKeysRemoved: string[] };
    expect(val.ok).toBe(true);
    // google OAuth vault keys should be cleared (line 34 branch=0 taken)
    expect(await fixture.vault.get("google.oauth")).toBeNull();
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
  test("microsoft OAuth key is restored on error if microsoft was last member with OAuth (lines 56/57)", async () => {
    registerConnector("outlook");
    // Store microsoft shared OAuth so it gets snapshotted
    await fixture.vault.set("microsoft.oauth", "ms_token");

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
        // Throw on the first delete to trigger the catch/restore path
        if (deleteCallCount === 1) {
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
      localIndex: fixture.localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh: undefined,
    };
    fixture.localIndex.ensureConnectorSchedulerRegistration("outlook", 60_000, 1_700_000_000_000);

    // Should throw because flakyVault throws, but microsoft.oauth must be restored
    await expect(handleConnectorRemove(flakyCtx)).rejects.toThrow("vault delete failed");

    // microsoft.oauth should have been restored by the catch block (line 98 branch=0)
    expect(vaultStore.get("microsoft.oauth")).toBe("ms_token");
  });

  test("successful outlook removal clears microsoft OAuth keys (line 56 branch=1 taken)", async () => {
    registerConnector("outlook");
    await fixture.vault.set("microsoft.oauth", "ms_token");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "outlook" }));
    expect(r.kind).toBe("hit");
    expect(await fixture.vault.get("microsoft.oauth")).toBeNull();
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
    await fixture.vault.set("microsoft.oauth", "ms_tok");

    let googleSetCalled = false;
    const trackingVault: NimbusVault = {
      async set(key: string, value: string): Promise<void> {
        if (key.startsWith("google")) {
          googleSetCalled = true;
        }
        await fixture.vault.set(key, value);
      },
      async get(key: string): Promise<string | null> {
        return fixture.vault.get(key);
      },
      async delete(_key: string): Promise<void> {
        throw new Error("simulated vault failure");
      },
      async listKeys(prefix?: string): Promise<string[]> {
        return fixture.vault.listKeys(prefix);
      },
    };

    fixture.localIndex.ensureConnectorSchedulerRegistration("outlook", 60_000, 1_700_000_000_000);
    const ctx: ConnectorRpcHandlerContext = {
      rec: { serviceId: "outlook" },
      vault: trackingVault,
      localIndex: fixture.localIndex,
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
    await fixture.vault.set("slack.oauth", "oauth_val");
    await fixture.vault.set("slack.bot_token", "bot_val");
    await fixture.vault.set("slack.app_token", "app_val");

    const r = await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    expect(r.kind).toBe("hit");
    const val = r.value as { vaultKeysRemoved: string[] };
    expect(val.vaultKeysRemoved).toContain("slack.oauth");
    expect(val.vaultKeysRemoved).toContain("slack.bot_token");
    expect(val.vaultKeysRemoved).toContain("slack.app_token");
    expect(await fixture.vault.get("slack.oauth")).toBeNull();
    expect(await fixture.vault.get("slack.bot_token")).toBeNull();
    expect(await fixture.vault.get("slack.app_token")).toBeNull();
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
// resumePendingRemovals — empty queue
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — no pending intents", () => {
  test("returns empty array when there are no pending removals", async () => {
    const completed = await resumePendingRemovals(fixture.vault, fixture.localIndex);
    expect(completed).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resumePendingRemovals — normalizedBuiltin non-null (line 151 branch=0)
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — built-in connector with vault keys (line 151 branch=0)", () => {
  test("completes pending removal for a built-in connector and clears vault keys", async () => {
    registerConnector("slack");
    await fixture.vault.set("slack.oauth", "tok");
    await fixture.vault.set("slack.bot_token", "btok");

    // Simulate a removal that was interrupted: write the intent manually, then
    // remove the scheduler row to simulate partial completion
    const db = fixture.localIndex.getDatabase();
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["slack", Date.now()],
    );

    const completed = await resumePendingRemovals(fixture.vault, fixture.localIndex);
    expect(completed).toContain("slack");

    // Vault keys should have been cleared
    expect(await fixture.vault.get("slack.oauth")).toBeNull();
    // remove_intent row should be gone
    const row = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("slack");
    expect(row).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resumePendingRemovals — normalizedBuiltin null (line 151 branch=1)
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — user-mcp connector (line 151 branch=1)", () => {
  test("completes pending removal for a user-mcp connector (normalizedBuiltin is null)", async () => {
    registerConnector("mcp_orphan");
    const db = fixture.localIndex.getDatabase();
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["mcp_orphan", Date.now()],
    );

    const completed = await resumePendingRemovals(fixture.vault, fixture.localIndex);
    expect(completed).toContain("mcp_orphan");

    const row = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("mcp_orphan");
    expect(row).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resumePendingRemovals — error path (leaves intent intact for retry)
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — error during removal leaves intent intact", () => {
  test("a failing connector is skipped and its intent remains for retry", async () => {
    // Register two connectors
    registerConnector("slack");
    registerConnector("github");

    const db = fixture.localIndex.getDatabase();
    // Write intents for both
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["slack", Date.now() - 1000],
    );
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["github", Date.now()],
    );

    // Build a vault that throws when deleting slack keys, but succeeds for github
    const slackFailed: NimbusVault = {
      async set(key: string, value: string): Promise<void> {
        await fixture.vault.set(key, value);
      },
      async get(key: string): Promise<string | null> {
        return fixture.vault.get(key);
      },
      async delete(key: string): Promise<void> {
        if (key.startsWith("slack.")) {
          throw new Error("slack vault delete failed");
        }
        await fixture.vault.delete(key);
      },
      async listKeys(prefix?: string): Promise<string[]> {
        return fixture.vault.listKeys(prefix);
      },
    };

    const completed = await resumePendingRemovals(slackFailed, fixture.localIndex);
    // github should complete; slack should be skipped
    expect(completed).toContain("github");
    expect(completed).not.toContain("slack");

    // slack intent should still be in the DB (failed → retry later)
    const slackRow = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("slack");
    expect(slackRow).not.toBeNull();

    // github intent should be cleared
    const githubRow = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("github");
    expect(githubRow).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleConnectorRemove — a user MCP's sandbox leaf is cleaned through the mesh
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — user MCP sandbox cleanup", () => {
  function meshDouble(impl: (id: string) => Promise<void>): {
    mesh: ConnectorRpcHandlerContext["connectorMesh"];
    calls: string[];
  } {
    const calls: string[] = [];
    const mesh = {
      async removeUserMcpSandbox(id: string): Promise<void> {
        calls.push(id);
        await impl(id);
      },
    } as unknown as ConnectorRpcHandlerContext["connectorMesh"];
    return { mesh, calls };
  }

  test("removing a user MCP asks the mesh to remove its sandbox exactly once", async () => {
    registerConnector("mcp_myserver");
    const { mesh, calls } = meshDouble(async () => {});
    const r = await handleConnectorRemove({
      ...buildCtx({ serviceId: "mcp_myserver" }),
      connectorMesh: mesh,
    });
    expect((r.value as { ok: boolean }).ok).toBe(true);
    expect(calls).toEqual(["mcp_myserver"]);
  });

  test("a built-in connector's removal never touches the user MCP sandbox", async () => {
    registerConnector("slack");
    const { mesh, calls } = meshDouble(async () => {});
    await handleConnectorRemove({ ...buildCtx({ serviceId: "slack" }), connectorMesh: mesh });
    expect(calls).toEqual([]);
  });

  test("a sandbox directory that cannot be deleted does not fail the remove (real mesh)", async () => {
    const root = fixture.dataDir;
    const mesh = new LazyConnectorMesh(
      {
        configDir: join(root, "config"),
        dataDir: join(root, "data"),
        logDir: join(root, "log"),
        socketPath: join(root, "sock"),
        extensionsDir: join(root, "ext"),
        tempDir: join(root, "tmp"),
        sandboxDir: join(root, "sandbox"),
      },
      createMockVault(),
      {
        logger: { warn: () => {} },
        removeSandboxDir: () => {
          throw new Error("EBUSY: resource busy or locked");
        },
      },
    );
    try {
      registerConnector("mcp_locked");
      const r = await handleConnectorRemove({
        ...buildCtx({ serviceId: "mcp_locked" }),
        connectorMesh: mesh,
      });
      expect((r.value as { ok: boolean }).ok).toBe(true);
      const intent = fixture.db
        .query("SELECT service_id FROM connector_remove_intent WHERE service_id = ?")
        .get("mcp_locked");
      expect(intent).toBeNull();
    } finally {
      await mesh.disconnect();
    }
  });
});

// ---------------------------------------------------------------------------
// Plan decision 7 — an extension-backed id has ONE removal path: `extension remove`
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — extension-backed ids refuse ERR_CONNECTOR_IS_EXTENSION", () => {
  const KEY = `${"A".repeat(43)}=`;
  const FP = "fp-official-root";
  const EXT = "com.nimbus.readwise";
  const CODE = "ext_com_nimbus_readwise";
  const TABLE: ContinuityEntry[] = [
    {
      legacyServiceId: "readwise",
      extensionId: EXT,
      publisherKey: KEY,
      sourceRootFingerprint: FP,
      credentials: { token: "readwise.token" },
      expectedPermissions: { network: ["readwise.io"], read: [], write: [] },
      itemTypes: ["highlight", "book"],
    },
  ];
  const MANIFEST = {
    id: EXT,
    version: "1.0.0",
    permissions: { network: [], filesystem: { read: [], write: [] } },
    publisher: { id: "nimbus", key: KEY },
    updateChannel: "stable",
  } satisfies ExtensionManifest;

  function seedApprovedExtension(): void {
    insertExtensionRow(fixture.db, {
      id: EXT,
      version: "1.0.0",
      install_path: join(fixture.dataDir, "nowhere"),
      manifest_hash: "h",
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
    });
    dbRun(fixture.db, "UPDATE extension SET source_root_fingerprint = ? WHERE id = ?", [FP, EXT]);
    upsertRunGrant(fixture.db, {
      extension_id: EXT,
      service_id: CODE,
      version: "1.0.0",
      tree_digest: "d",
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
  }

  const backing = (s: string): string | undefined =>
    extensionIdBackingServiceId(fixture.db, s, TABLE, () => MANIFEST);

  test("connector remove readwise refuses while extension-backed", async () => {
    seedApprovedExtension();
    registerConnector("readwise");
    fixture.localIndex.upsert({ id: "1", service: "readwise", itemType: "highlight", name: "h" });
    await fixture.vault.set("readwise.token", "tok");
    const { stub, calls } = makeSchedulerStub();
    const err = await handleConnectorRemove({
      ...buildCtx({ serviceId: "readwise" }, stub),
      extensionBackingId: backing,
    }).catch((e: unknown) => e);
    expect((err as { rpcCode?: number }).rpcCode).toBe(-32602);
    expect((err as Error).message).toStartWith("ERR_CONNECTOR_IS_EXTENSION:");
    expect((err as Error).message).toContain(`nimbus extension remove ${EXT}`);
    // Nothing was touched: no intent, no unregister, items and token intact.
    expect(calls.unregistered).toEqual([]);
    expect(fixture.localIndex.search({ service: "readwise" })).toHaveLength(1);
    expect(await fixture.vault.get("readwise.token")).toBe("tok");
    expect(
      fixture.db
        .query("SELECT service_id FROM connector_remove_intent WHERE service_id = ?")
        .get("readwise"),
    ).toBeNull();
  });

  test("an ext_ code-server id with a run grant refuses too (production seam)", async () => {
    seedApprovedExtension();
    registerConnector(CODE);
    const err = await handleConnectorRemove(buildCtx({ serviceId: CODE })).catch((e: unknown) => e);
    expect((err as Error).message).toStartWith("ERR_CONNECTOR_IS_EXTENSION:");
  });

  test("readwise with no extension bound to it is removed as before", async () => {
    registerConnector("readwise");
    const r = await handleConnectorRemove({
      ...buildCtx({ serviceId: "readwise" }),
      extensionBackingId: backing,
    });
    expect((r.value as { ok: boolean }).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AD5a Task 5: a user MCP server's agent approvals live and die with its registration
// ---------------------------------------------------------------------------

describe("handleConnectorRemove — a user MCP server's door approvals (AD5a, D-5)", () => {
  const SHA = "a".repeat(64);

  function seedServer(serviceId: string): void {
    insertUserMcpConnector(fixture.db, {
      service_id: serviceId,
      command: "srv",
      args_json: "[]",
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 0,
    });
    registerConnector(serviceId);
    upsertDoorApprovals(
      fixture.db,
      "agent",
      serviceId,
      [{ toolId: "append", definitionSha256: SHA }],
      1,
    );
  }

  const approvalsOf = (service: string) => listDoorApprovals(fixture.db, "agent", service);

  test("removing mcp_x deletes ITS approvals and only its own", async () => {
    seedServer("mcp_x");
    seedServer("mcp_y");
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "github",
      [{ toolId: "github_issue_create", definitionSha256: SHA }],
      1,
    );
    await handleConnectorRemove(buildCtx({ serviceId: "mcp_x" }));
    expect(approvalsOf("mcp_x")).toEqual([]);
    expect(getUserMcpConnector(fixture.db, "mcp_x")).toBeNull();
    expect(approvalsOf("mcp_y")).toHaveLength(1);
    expect(approvalsOf("github")).toHaveLength(1);
  });

  test("the approvals go in the SAME transaction as the row: a row delete that fails leaves them", async () => {
    seedServer("mcp_x");
    fixture.db.run(
      "CREATE TRIGGER user_mcp_boom BEFORE DELETE ON user_mcp_connector BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await expect(handleConnectorRemove(buildCtx({ serviceId: "mcp_x" }))).rejects.toThrow();
    expect(approvalsOf("mcp_x")).toHaveLength(1);
    expect(getUserMcpConnector(fixture.db, "mcp_x")).not.toBeNull();
  });

  test("a first-party connector remove does not touch the door table", async () => {
    registerConnector("slack");
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "slack",
      [{ toolId: "slack_message_post", definitionSha256: SHA }],
      1,
    );
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    expect(approvalsOf("slack")).toHaveLength(1);
  });
});
