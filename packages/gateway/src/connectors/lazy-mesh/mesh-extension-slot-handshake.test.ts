/**
 * The handshake refusal on the `mesh:ext:` slot: a child that the `__nimbus-handshake` role refused
 * exits before MCP comes up, so its listing fails exactly like any other failed start. The slot
 * then reads the reason the role wrote (through the preparation's `readHandshakeRefusal`) and
 * surfaces it as `ERR_EXTENSION_RUN_HANDSHAKE` instead of the generic start failure.
 *
 * A sibling of `mesh-extension-slot.test.ts` (capped by the file-size ratchet). No real child is
 * spawned: the client is a fake, and the host's `stopLazyClient` calls `forgetService`
 * synchronously and only then awaits the disconnect, as `MeshCore.stopLazyClient` does.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MCPClient } from "@mastra/mcp";

import { ExtensionRunGrantError } from "../../extensions/run-grant-error.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { createMockVault } from "../../vault/mock.ts";
import { getConnectorHealth } from "../health.ts";
import { type ExtensionSlotHost, ExtensionSlots } from "./extension-slot.ts";
import type { ExtensionSlotSource, PreparedExtensionSpawn } from "./extension-slot-source.ts";
import { EXT_MESH_PREFIX } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";

const SERVICE_ID = "ext_foo";
const EXTENSION_ID = "foo-ext";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** One fake client; `startError` makes `listToolsWithErrors` report a per-server failure. */
function fakeClient(events: string[], startError: string | undefined): MCPClient {
  const client = {
    listTools: () => Promise.resolve({}),
    listToolsWithErrors: () =>
      Promise.resolve(
        startError === undefined
          ? { tools: { ext_foo_echo: {} }, errors: {} }
          : { tools: {}, errors: { [SERVICE_ID]: startError } },
      ),
    disconnect: async () => {
      // Yield first, so a reader called before the stop resolved would be seen out of order.
      await Promise.resolve();
      events.push("disconnected");
    },
  };
  return client as unknown as MCPClient;
}

/** A source whose one preparation carries `reader` (or none) as `readHandshakeRefusal`. */
function sourceWith(
  events: string[],
  reader: (() => string | undefined) | undefined,
): ExtensionSlotSource {
  return {
    listServiceIds: () => [SERVICE_ID],
    isAllowed: () => true,
    disabledExtensionIdFor: () => undefined,
    prepareSpawn(serviceId: string): Promise<PreparedExtensionSpawn> {
      return Promise.resolve({
        extensionId: EXTENSION_ID,
        serviceId,
        spec: { command: "echo-server", args: [], env: {} },
        discard: () => undefined,
        ...(reader === undefined
          ? {}
          : {
              readHandshakeRefusal: () => {
                events.push("read");
                return reader();
              },
            }),
      });
    },
  };
}

/** `ExtensionSlots` over a fake host shaped like `MeshCore`: forget synchronously, then disconnect. */
function slotsWith(opts: { reader: (() => string | undefined) | undefined; startError?: string }): {
  slots: ExtensionSlots;
  events: string[];
  healthDb: Database;
} {
  const events: string[] = [];
  const healthDb = new Database(":memory:");
  cleanups.push(() => healthDb.close());
  LocalIndex.ensureSchema(healthDb);
  const clients = new Map<string, MCPClient>();
  const host: ExtensionSlotHost = {
    getLazyClient: (key) => clients.get(key),
    setLazyClient: (key, client) => {
      clients.set(key, client);
    },
    clearLazyIdle: () => undefined,
    bumpToolsEpoch: () => undefined,
    scheduleLazyDisconnect: () => undefined,
    async stopLazyClient(key) {
      const c = clients.get(key);
      clients.delete(key);
      const done = c === undefined ? Promise.resolve() : c.disconnect();
      events.push("forget");
      slots.forgetService(key.slice(EXT_MESH_PREFIX.length));
      await done;
    },
  };
  const slots: ExtensionSlots = new ExtensionSlots(host, {
    source: sourceWith(events, opts.reader),
    spawnGate: undefined,
    healthDb,
    createClient: () => fakeClient(events, opts.startError ?? "Connection closed"),
  });
  return { slots, events, healthDb };
}

async function refusal(p: Promise<unknown>): Promise<ExtensionRunGrantError> {
  const settled = await p.then(
    (v) => new Error(`resolved: ${JSON.stringify(v)}`),
    (e: unknown) => e,
  );
  expect(settled).toBeInstanceOf(ExtensionRunGrantError);
  return settled as ExtensionRunGrantError;
}

describe("mesh:ext: slot — a handshake refusal reaches the owner", () => {
  test("a recorded reason token rejects ERR_EXTENSION_RUN_HANDSHAKE and the health row records it", async () => {
    const { slots, events, healthDb } = slotsWith({ reader: () => "declaration-mismatch" });
    const err = await refusal(slots.listToolsUnfiltered(SERVICE_ID));
    expect(err.code).toBe("ERR_EXTENSION_RUN_HANDSHAKE");
    expect(err.message).toBe(
      `ERR_EXTENSION_RUN_HANDSHAKE: ${SERVICE_ID} refused the contract handshake: declaration-mismatch`,
    );
    // The reader left the map before the stop (whose synchronous forgetService did NOT call it),
    // and ran once, after the disconnect had finished: the role has exited and its file is whole.
    expect(events).toEqual(["forget", "disconnected", "read"]);
    const snap = getConnectorHealth(healthDb, SERVICE_ID);
    expect(snap.state).toBe("error");
    expect(snap.lastError ?? "").toContain("ERR_EXTENSION_RUN_HANDSHAKE");
  });

  test("no recorded reason keeps ERR_EXTENSION_RUN_START_FAILED, with the failure in the message", async () => {
    const { slots, events, healthDb } = slotsWith({ reader: () => undefined, startError: "boom" });
    const err = await refusal(slots.listToolsUnfiltered(SERVICE_ID));
    expect(err.code).toBe("ERR_EXTENSION_RUN_START_FAILED");
    expect(err.message).toContain(`${SERVICE_ID} did not start: boom`);
    expect(events).toEqual(["forget", "disconnected", "read"]);
    expect(getConnectorHealth(healthDb, SERVICE_ID).lastError ?? "").toContain(
      "ERR_EXTENSION_RUN_START_FAILED",
    );
  });

  test("a non-declaring spawn (no reader) fails ERR_EXTENSION_RUN_START_FAILED as before", async () => {
    const { slots, events } = slotsWith({ reader: undefined });
    expect((await refusal(slots.listToolsUnfiltered(SERVICE_ID))).code).toBe(
      "ERR_EXTENSION_RUN_START_FAILED",
    );
    expect(events).toEqual(["forget", "disconnected"]);
  });

  test("forgetService calls a reader still in the map (deleting a stray file) and drops it", async () => {
    let calls = 0;
    const { slots } = slotsWith({
      reader: () => {
        calls += 1;
        return undefined;
      },
    });
    expect(await slots.ensureRunning(SERVICE_ID)).toBe(true);
    slots.forgetService(SERVICE_ID);
    expect(calls).toBe(1);
    slots.forgetService(SERVICE_ID);
    expect(calls).toBe(1);
  });
});

describe("Review Focus 5 (unit half): stopExtensionClient consumes the reader", () => {
  function makePaths(): PlatformPaths {
    const root = mkdtempSync(join(tmpdir(), "nimbus-mesh-ext-hs-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return {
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
    };
  }

  test("after stopExtensionClient the reader for that service id was called once and is gone", async () => {
    const events: string[] = [];
    const mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: sourceWith(events, () => undefined),
      createExtensionClient: () => fakeClient(events, undefined),
    });
    cleanups.push(() => mesh.disconnect());
    expect(Object.keys((await mesh.listExtensionTools(SERVICE_ID)) ?? {})).toEqual([
      "ext_foo_echo",
    ]);
    expect(events).toEqual([]);
    await mesh.stopExtensionClient(EXTENSION_ID);
    expect(events.filter((e) => e === "read")).toHaveLength(1);
    // Gone: a later forget of the same id (the mesh's shutdown) calls nothing more.
    await mesh.disconnect();
    expect(events.filter((e) => e === "read")).toHaveLength(1);
    expect(mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);
  });
});
