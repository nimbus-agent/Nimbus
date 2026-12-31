import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { insertExtensionRow } from "../../automation/extension-store.ts";
import {
  listDoorApprovals,
  upsertDoorApprovals,
} from "../../connectors/connector-writes/door-approval-store.ts";
import { extensionIdBackingServiceId } from "../../connectors/extension-sync/extension-identity.ts";
import { LazyConnectorMesh } from "../../connectors/lazy-mesh/mesh.ts";
import { getUserMcpConnector, insertUserMcpConnector } from "../../connectors/user-mcp-store.ts";
import { dbRun } from "../../db/write.ts";
import { SIGN_IN_CHANGED_REFUSAL, watchSignIn } from "../../engine/pinned-state.ts";
import type { ContinuityEntry } from "../../extensions/continuity/continuity-table.ts";
import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { upsertRunGrant } from "../../extensions/run-grant-store.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { handleConnectorRemove } from "./removal.ts";
import { makeSchedulerStub, setupRemovalTests } from "./testing/removal.test-helpers.ts";

const scene = setupRemovalTests();
const { registerConnector, buildCtx } = scene;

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
      restartServices: () => {},
    } as unknown as ConnectorRpcHandlerContext["connectorMesh"];
    return { mesh, calls };
  }

  test("removing a user MCP asks the mesh to remove its sandbox exactly once", async () => {
    registerConnector("mcp_myserver");
    const { mesh, calls } = meshDouble(async () => {});
    const changed = watchSignIn("mcp_myserver");
    const r = await handleConnectorRemove({
      ...buildCtx({ serviceId: "mcp_myserver" }),
      connectorMesh: mesh,
    });
    expect((r.value as { ok: boolean }).ok).toBe(true);
    expect(calls).toEqual(["mcp_myserver"]);
    expect(changed("approved")).toBe(SIGN_IN_CHANGED_REFUSAL);
  });

  test("a built-in connector's removal never touches the user MCP sandbox", async () => {
    registerConnector("slack");
    const { mesh, calls } = meshDouble(async () => {});
    await handleConnectorRemove({ ...buildCtx({ serviceId: "slack" }), connectorMesh: mesh });
    expect(calls).toEqual([]);
  });

  test("a sandbox directory that cannot be deleted does not fail the remove (real mesh)", async () => {
    const root = scene.fixture.dataDir;
    const mesh = new LazyConnectorMesh(
      {
        runtimeDir: join(root, "data"),
        baseConfigDir: join(root, "config"),
        profile: { name: "default", separate: false, source: "default" as const },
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
      const intent = scene.fixture.db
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
    insertExtensionRow(scene.fixture.db, {
      id: EXT,
      version: "1.0.0",
      install_path: join(scene.fixture.dataDir, "nowhere"),
      manifest_hash: "h",
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
    });
    dbRun(scene.fixture.db, "UPDATE extension SET source_root_fingerprint = ? WHERE id = ?", [
      FP,
      EXT,
    ]);
    upsertRunGrant(scene.fixture.db, {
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
    extensionIdBackingServiceId(scene.fixture.db, s, TABLE, () => MANIFEST);

  test("connector remove readwise refuses while extension-backed", async () => {
    seedApprovedExtension();
    registerConnector("readwise");
    scene.fixture.localIndex.upsert({
      id: "1",
      service: "readwise",
      itemType: "highlight",
      name: "h",
    });
    await scene.fixture.vault.set("readwise.token", "tok");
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
    expect(scene.fixture.localIndex.search({ service: "readwise" })).toHaveLength(1);
    expect(await scene.fixture.vault.get("readwise.token")).toBe("tok");
    expect(
      scene.fixture.db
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
    insertUserMcpConnector(scene.fixture.db, {
      service_id: serviceId,
      command: "srv",
      args_json: "[]",
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 0,
    });
    registerConnector(serviceId);
    upsertDoorApprovals(
      scene.fixture.db,
      "agent",
      serviceId,
      [{ toolId: "append", definitionSha256: SHA }],
      1,
    );
  }

  const approvalsOf = (service: string) => listDoorApprovals(scene.fixture.db, "agent", service);

  test("removing mcp_x deletes ITS approvals and only its own", async () => {
    seedServer("mcp_x");
    seedServer("mcp_y");
    upsertDoorApprovals(
      scene.fixture.db,
      "agent",
      "github",
      [{ toolId: "github_issue_create", definitionSha256: SHA }],
      1,
    );
    await handleConnectorRemove(buildCtx({ serviceId: "mcp_x" }));
    expect(approvalsOf("mcp_x")).toEqual([]);
    expect(getUserMcpConnector(scene.fixture.db, "mcp_x")).toBeNull();
    expect(approvalsOf("mcp_y")).toHaveLength(1);
    expect(approvalsOf("github")).toHaveLength(1);
  });

  test("the approvals go in the SAME transaction as the row: a row delete that fails leaves them", async () => {
    seedServer("mcp_x");
    scene.fixture.db.run(
      "CREATE TRIGGER user_mcp_boom BEFORE DELETE ON user_mcp_connector BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await expect(handleConnectorRemove(buildCtx({ serviceId: "mcp_x" }))).rejects.toThrow();
    expect(approvalsOf("mcp_x")).toHaveLength(1);
    expect(getUserMcpConnector(scene.fixture.db, "mcp_x")).not.toBeNull();
  });

  test("a first-party connector remove does not touch the door table", async () => {
    registerConnector("slack");
    upsertDoorApprovals(
      scene.fixture.db,
      "agent",
      "slack",
      [{ toolId: "slack_message_post", definitionSha256: SHA }],
      1,
    );
    await handleConnectorRemove(buildCtx({ serviceId: "slack" }));
    expect(approvalsOf("slack")).toHaveLength(1);
  });
});
