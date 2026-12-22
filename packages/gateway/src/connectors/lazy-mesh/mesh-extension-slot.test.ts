/**
 * The `mesh:ext:<serviceId>` slot: an approved extension's lazily spawned MCP client, and the
 * `stopExtensionClient` hook that must actually stop it (disable / revoke / failed startup verify).
 *
 * No real child process is spawned here (a macOS `bun test --parallel` bug hangs on them): the
 * mesh's `createExtensionClient` seam hands back a fake client. The real spawn is proven by an e2e.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { MCPClient as RealMCPClient } from "@mastra/mcp";

import { ExtensionRunGrantError } from "../../extensions/run-grant-error.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { extensionStageRootFor, sandboxCwdFor } from "../../platform/sandbox/sandbox-cwd.ts";
import { createMockVault } from "../../vault/mock.ts";
import { getConnectorHealth } from "../health.ts";
import { defaultCreateExtensionClient } from "./extension-slot.ts";
import type { ExtensionSlotSource } from "./extension-slot-source.ts";
import { EXT_MESH_PREFIX, extensionMeshKey } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import {
  codeOf,
  EXTENSION_ID,
  type FakeTools,
  harness,
  SERVICE_ID,
  setupMeshExtensionSlotTests,
  slots,
} from "./testing/mesh-extension-slot.test-helpers.ts";

const fixture = setupMeshExtensionSlotTests();
const { openDbs, makePaths } = fixture;

describe("mesh:ext: slot", () => {
  test("keys", () => {
    expect(EXT_MESH_PREFIX).toBe("mesh:ext:");
    expect(extensionMeshKey(SERVICE_ID)).toBe("mesh:ext:ext_foo");
  });

  test("no source, or an id the source does not list → undefined, nothing prepared", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    expect(await fixture.mesh.listExtensionTools(SERVICE_ID)).toBeUndefined();
    await fixture.mesh.disconnect();
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    expect(await fixture.mesh.listExtensionTools("ext_other")).toBeUndefined();
    expect(h.prepareCalls).toBe(0);
  });

  test("first list prepares once; a second within the idle window does not re-prepare", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const tools = await fixture.mesh.listExtensionTools(SERVICE_ID);
    expect(Object.keys(tools ?? {})).toEqual(["ext_foo_echo"]);
    expect(h.prepareCalls).toBe(1);
    expect(Object.keys(h.clients[0]?.servers ?? {})).toEqual([SERVICE_ID]);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(true);

    await fixture.mesh.listExtensionTools(SERVICE_ID);
    expect(h.prepareCalls).toBe(1);
    expect(h.clients).toHaveLength(1);
  });

  test("concurrent lists with no live client share ONE prepareSpawn", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const [a, b] = await Promise.all([
      fixture.mesh.listExtensionTools(SERVICE_ID),
      fixture.mesh.listExtensionTools(SERVICE_ID),
    ]);
    expect(Object.keys(a ?? {})).toEqual(["ext_foo_echo"]);
    expect(Object.keys(b ?? {})).toEqual(["ext_foo_echo"]);
    expect(h.prepareCalls).toBe(1);
    expect(h.clients).toHaveLength(1);
  });

  test("stopExtensionClient stops the slot; the next list re-prepares (re-verification per spawn)", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    await fixture.mesh.stopExtensionClient(EXTENSION_ID);
    expect(h.clients[0]?.disconnectCalls).toBe(1);
    expect(slots(fixture.mesh).has(extensionMeshKey(SERVICE_ID))).toBe(false);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);

    await fixture.mesh.listExtensionTools(SERVICE_ID);
    expect(h.prepareCalls).toBe(2);
    expect(h.clients).toHaveLength(2);
  });

  test("stopExtensionClient still stops the slot after the source stops listing the id (grant deleted)", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    h.setListed([]);
    await fixture.mesh.stopExtensionClient(EXTENSION_ID);
    expect(h.clients[0]?.disconnectCalls).toBe(1);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);
  });

  test("idle-timer expiry disconnects and clears the running record", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      inactivityMs: 5,
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(true);
    const deadline = Date.now() + 5_000;
    while (fixture.mesh.isExtensionRunning(EXTENSION_ID) && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);
    expect(h.clients[0]?.disconnectCalls).toBe(1);
  });

  test("a refused prepareSpawn rejects with its code, records persistent_error, leaves no slot", async () => {
    const healthDb = new Database(":memory:");
    openDbs.push(healthDb);
    LocalIndex.ensureSchema(healthDb);
    const h = harness();
    const source: ExtensionSlotSource = {
      listServiceIds: () => [SERVICE_ID],
      isAllowed: () => true,
      disabledExtensionIdFor: () => undefined,
      prepareSpawn: () =>
        Promise.reject(
          new ExtensionRunGrantError("ERR_EXTENSION_RUN_TREE_CHANGED", "tree digest changed"),
        ),
    };
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      healthDb,
      extensionSlots: source,
      createExtensionClient: h.createExtensionClient,
    });
    const err = await fixture.mesh.listExtensionTools(SERVICE_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionRunGrantError);
    expect((err as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_RUN_TREE_CHANGED");
    const snap = getConnectorHealth(healthDb, SERVICE_ID);
    expect(snap.state).toBe("error");
    expect(snap.lastError ?? "").toContain("ERR_EXTENSION_RUN_TREE_CHANGED");
    expect(slots(fixture.mesh).has(extensionMeshKey(SERVICE_ID))).toBe(false);
    expect(h.clients).toHaveLength(0);
  });

  test("with no health DB, or a non-grant error, the refusal still rejects and records nothing", async () => {
    const h = harness();
    const refusal = new ExtensionRunGrantError("ERR_EXTENSION_RUN_NOT_APPROVED", "revoked");
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: {
        listServiceIds: () => [SERVICE_ID],
        isAllowed: () => true,
        disabledExtensionIdFor: () => undefined,
        prepareSpawn: () => Promise.reject(refusal),
      },
      createExtensionClient: h.createExtensionClient,
    });
    await expect(fixture.mesh.listExtensionTools(SERVICE_ID)).rejects.toBe(refusal);
    await fixture.mesh.disconnect();

    const healthDb = new Database(":memory:");
    openDbs.push(healthDb);
    LocalIndex.ensureSchema(healthDb);
    const boom = new Error("disk gone");
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      healthDb,
      extensionSlots: {
        listServiceIds: () => [SERVICE_ID],
        isAllowed: () => true,
        disabledExtensionIdFor: () => undefined,
        prepareSpawn: () => Promise.reject(boom),
      },
      createExtensionClient: h.createExtensionClient,
    });
    await expect(fixture.mesh.listExtensionTools(SERVICE_ID)).rejects.toBe(boom);
    expect(getConnectorHealth(healthDb, SERVICE_ID).state).not.toBe("error");
    expect(h.clients).toHaveLength(0);
  });

  test("the default client factory builds an unconnected MCPClient", async () => {
    const client = defaultCreateExtensionClient(`nimbus-extension-test-${Date.now()}`, {
      [SERVICE_ID]: { command: "echo-server", args: [], env: {} },
    });
    expect(client).toBeInstanceOf(RealMCPClient);
    await client.disconnect();
  });

  test("a first successful spawn of a never-observed id writes no health row", async () => {
    const healthDb = new Database(":memory:");
    openDbs.push(healthDb);
    LocalIndex.ensureSchema(healthDb);
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      healthDb,
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    expect(getConnectorHealth(healthDb, SERVICE_ID).state).toBe("not_configured");
  });

  test("listToolsForDispatcher never lists a live ext slot and its merged map holds no ext_ key", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    // The filesystem client would spawn a real server: replace it with an empty fake.
    (fixture.mesh as unknown as { filesystem: unknown }).filesystem = {
      listTools: (): Promise<FakeTools> => Promise.resolve({}),
      disconnect: (): Promise<void> => Promise.resolve(),
    };
    const callsBefore = h.clients[0]?.listToolsCalls ?? -1;
    const merged = await fixture.mesh.listToolsForDispatcher();
    expect(h.clients[0]?.listToolsCalls).toBe(callsBefore);
    expect(Object.keys(merged).filter((k) => k.startsWith("ext_"))).toEqual([]);
    expect(slots(fixture.mesh).get(extensionMeshKey(SERVICE_ID))?.client).toBeDefined();
  });

  test("extensionSpawnGate: nothing is prepared until the gate resolves", async () => {
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      extensionSpawnGate: gate,
      createExtensionClient: h.createExtensionClient,
    });
    const pending = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    expect(h.prepareCalls).toBe(0);
    open();
    expect(Object.keys((await pending) ?? {})).toEqual(["ext_foo_echo"]);
    expect(h.prepareCalls).toBe(1);
  });

  test("ForDispatcher wraps each tool in the slot's drain refcount", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const tools = await fixture.mesh.listExtensionToolsForDispatcher(SERVICE_ID);
    const drain = slots(fixture.mesh).get(extensionMeshKey(SERVICE_ID))?.drain;
    let countDuring = -1;
    const call = tools?.["ext_foo_echo"]?.execute?.({});
    countDuring = drain?.count ?? -1;
    expect(await call).toBe("echo");
    expect(countDuring).toBe(1);
    expect(drain?.count).toBe(0);
    expect(await fixture.mesh.listExtensionToolsForDispatcher("ext_missing")).toBeUndefined();
  });

  test("listOwnerCodeServerTools routes by prefix", async () => {
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
      listUserMcpConnectors: () => [],
    });
    expect(Object.keys((await fixture.mesh.listOwnerCodeServerTools(SERVICE_ID)) ?? {})).toEqual([
      "ext_foo_echo",
    ]);
    expect(
      Object.keys((await fixture.mesh.listOwnerCodeServerToolsForDispatcher(SERVICE_ID)) ?? {}),
    ).toEqual(["ext_foo_echo"]);
    expect(await fixture.mesh.listOwnerCodeServerTools("mcp_missing")).toBeUndefined();
    expect(await fixture.mesh.listOwnerCodeServerToolsForDispatcher("mcp_missing")).toBeUndefined();
  });
});

describe("mesh:ext: slot — policy, start failure, disabled", () => {
  test("org policy re-read on REUSE: a tightened allowlist stops the live child and refuses POLICY", async () => {
    const healthDb = new Database(":memory:");
    openDbs.push(healthDb);
    LocalIndex.ensureSchema(healthDb);
    const h = harness();
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      healthDb,
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(true);
    h.setAllowed(false);
    expect(await codeOf(fixture.mesh.listExtensionTools(SERVICE_ID))).toBe(
      "ERR_EXTENSION_RUN_POLICY",
    );
    expect(h.clients[0]?.disconnectCalls).toBe(1);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);
    expect(slots(fixture.mesh).get(extensionMeshKey(SERVICE_ID))?.client).toBeUndefined();
    expect(getConnectorHealth(healthDb, SERVICE_ID).lastError ?? "").toContain(
      "ERR_EXTENSION_RUN_POLICY",
    );
    // Allowed again: the next listing spawns afresh (re-verified), not the stopped client.
    h.setAllowed(true);
    expect(Object.keys((await fixture.mesh.listExtensionTools(SERVICE_ID)) ?? {})).toEqual([
      "ext_foo_echo",
    ]);
    expect(h.prepareCalls).toBe(2);
  });

  test("a child that failed to start rejects START_FAILED, records it, and is not left running", async () => {
    const healthDb = new Database(":memory:");
    openDbs.push(healthDb);
    LocalIndex.ensureSchema(healthDb);
    const h = harness({ startError: (i) => (i === 0 ? "spawn EPERM" : undefined) });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      healthDb,
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const err = await fixture.mesh.listExtensionTools(SERVICE_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionRunGrantError);
    expect((err as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_RUN_START_FAILED");
    expect((err as Error).message).toContain("spawn EPERM");
    expect(h.clients[0]?.disconnectCalls).toBe(1);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);
    expect(slots(fixture.mesh).get(extensionMeshKey(SERVICE_ID))?.client).toBeUndefined();
    const snap = getConnectorHealth(healthDb, SERVICE_ID);
    expect(snap.state).toBe("error");
    expect(snap.lastError ?? "").toContain("ERR_EXTENSION_RUN_START_FAILED");
    // The retry spawns a fresh child, and its success clears the recorded error.
    expect(Object.keys((await fixture.mesh.listExtensionTools(SERVICE_ID)) ?? {})).toEqual([
      "ext_foo_echo",
    ]);
    expect(getConnectorHealth(healthDb, SERVICE_ID).state).toBe("healthy");
  });

  test("an approved-but-disabled extension refuses DISABLED naming it, not 'not registered'", async () => {
    const h = harness();
    h.setListed([]);
    h.setDisabled(EXTENSION_ID);
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const err = await fixture.mesh.listExtensionTools(SERVICE_ID).catch((e: unknown) => e);
    expect((err as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_RUN_DISABLED");
    expect((err as Error).message).toContain(`nimbus extension enable ${EXTENSION_ID}`);
    expect(h.prepareCalls).toBe(0);
  });

  test("a disable landing mid-preparation refuses DISABLED and creates no client", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const h = harness({ prepare: () => held });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const pending = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    h.setListed([]);
    h.setDisabled(EXTENSION_ID);
    release();
    expect(await codeOf(pending)).toBe("ERR_EXTENSION_RUN_DISABLED");
    expect(h.clients).toHaveLength(0);
  });
});

describe("removeExtensionSandbox", () => {
  test("deletes the stage root AND the old ext.<serviceId> leaf, and never throws on missing ones", async () => {
    const paths = makePaths();
    fixture.mesh = new LazyConnectorMesh(paths, createMockVault());
    const leaf = sandboxCwdFor(paths.sandboxDir, `ext.${SERVICE_ID}`);
    const stageRoot = extensionStageRootFor(paths.sandboxDir, SERVICE_ID);
    mkdirSync(leaf, { recursive: true });
    mkdirSync(join(stageRoot, "some-stage"), { recursive: true });
    await fixture.mesh.removeExtensionSandbox(SERVICE_ID);
    expect(existsSync(leaf)).toBe(false);
    expect(existsSync(stageRoot)).toBe(false);
    await expect(fixture.mesh.removeExtensionSandbox(SERVICE_ID)).resolves.toBeUndefined();
  });

  test("a delete that keeps failing is retried three times and never throws", async () => {
    let calls = 0;
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      removeSandboxDir: () => {
        calls += 1;
        throw new Error("EBUSY");
      },
    });
    await expect(fixture.mesh.removeExtensionSandbox(SERVICE_ID)).resolves.toBeUndefined();
    // Three attempts for each of the two directories.
    expect(calls).toBe(6);
  });
});
