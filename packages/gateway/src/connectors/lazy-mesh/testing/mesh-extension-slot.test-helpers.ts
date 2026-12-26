import type { Database } from "bun:sqlite";
import { afterEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MCPClient } from "@mastra/mcp";
import { ExtensionRunGrantError } from "../../../extensions/run-grant-error.ts";
import type { PlatformPaths } from "../../../platform/paths.ts";
import type { ExtensionSlotSource, PreparedExtensionSpawn } from "../extension-slot-source.ts";
import type { LazyConnectorMesh } from "../mesh.ts";
import type { LazyMcpSlot, ServerSpec } from "../slot.ts";

export const SERVICE_ID = "ext_foo";
export const EXTENSION_ID = "foo-ext";

export type FakeTools = Record<string, { execute?: (i: unknown, c?: unknown) => Promise<unknown> }>;

interface FakeClient {
  readonly id: string;
  readonly servers: Record<string, ServerSpec>;
  listTools(): Promise<FakeTools>;
  listToolsWithErrors(): Promise<{ tools: FakeTools; errors: Record<string, string> }>;
  disconnect(): Promise<void>;
  disconnectCalls: number;
  listToolsCalls: number;
}

/** A fake source plus a recording client factory. */
export function harness(
  opts: {
    listed?: () => readonly string[];
    prepare?: () => Promise<void>;
    /** Called per preparation (1-based); a returned error is thrown as the refusal. */
    refuse?: (call: number) => Error | undefined;
    /** Per client (0-based); the promise its disconnect() returns. Default: resolved. */
    disconnect?: (index: number) => Promise<void>;
    /** Per client (0-based); a per-server start error `listToolsWithErrors` reports. */
    startError?: (index: number) => string | undefined;
    /** Replaces the default `echo` tool map. */
    tools?: (serverKey: string) => FakeTools;
  } = {},
) {
  let prepareCalls = 0;
  let discards = 0;
  const clients: FakeClient[] = [];
  let listed: readonly string[] = [SERVICE_ID];
  let allowed = true;
  let disabled: string | undefined;
  const source: ExtensionSlotSource = {
    listServiceIds: () => (opts.listed === undefined ? listed : opts.listed()),
    isAllowed: () => allowed,
    disabledExtensionIdFor: () => disabled,
    async prepareSpawn(serviceId: string): Promise<PreparedExtensionSpawn> {
      prepareCalls += 1;
      const refusal = opts.refuse?.(prepareCalls);
      if (refusal !== undefined) throw refusal;
      await (opts.prepare?.() ?? Promise.resolve());
      return {
        extensionId: EXTENSION_ID,
        serviceId,
        spec: { command: "echo-server", args: [], env: {} },
        discard: () => {
          discards += 1;
        },
      };
    },
  };
  const createExtensionClient = (id: string, servers: Record<string, ServerSpec>): MCPClient => {
    const serverKey = Object.keys(servers)[0] ?? "";
    const tools = (): FakeTools =>
      opts.tools?.(serverKey) ?? {
        [`${serverKey}_echo`]: { execute: (): Promise<unknown> => Promise.resolve("echo") },
      };
    const client: FakeClient = {
      id,
      servers,
      listTools(): Promise<FakeTools> {
        client.listToolsCalls += 1;
        return Promise.resolve(tools());
      },
      listToolsWithErrors() {
        client.listToolsCalls += 1;
        const err = opts.startError?.(clients.indexOf(client));
        return Promise.resolve(
          err === undefined
            ? { tools: tools(), errors: {} }
            : { tools: {}, errors: { [serverKey]: err } },
        );
      },
      disconnect(): Promise<void> {
        client.disconnectCalls += 1;
        return opts.disconnect?.(clients.indexOf(client)) ?? Promise.resolve();
      },
      disconnectCalls: 0,
      listToolsCalls: 0,
    };
    clients.push(client);
    return client as unknown as MCPClient;
  };
  return {
    source,
    createExtensionClient,
    clients,
    get prepareCalls(): number {
      return prepareCalls;
    },
    get discards(): number {
      return discards;
    },
    setListed(ids: readonly string[]): void {
      listed = ids;
    },
    setAllowed(v: boolean): void {
      allowed = v;
    },
    setDisabled(id: string | undefined): void {
      disabled = id;
    },
  };
}

/** The code of the `ExtensionRunGrantError` `p` rejects with (fails the test if it resolves). */
export async function codeOf(p: Promise<unknown>): Promise<string> {
  const settled = await p.then(
    (v) => new Error(`resolved: ${JSON.stringify(v)}`),
    (e: unknown) => e,
  );
  expect(settled).toBeInstanceOf(ExtensionRunGrantError);
  return (settled as ExtensionRunGrantError).code;
}

export function slots(m: LazyConnectorMesh): Map<string, LazyMcpSlot> {
  return (m as unknown as { lazySlots: Map<string, LazyMcpSlot> }).lazySlots;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupMeshExtensionSlotTests() {
  const createdRoots: string[] = [];

  const openDbs: Database[] = [];

  let mesh: LazyConnectorMesh | undefined;

  function makePaths(): PlatformPaths {
    const root = mkdtempSync(join(tmpdir(), "nimbus-mesh-ext-"));
    createdRoots.push(root);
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

  afterEach(async () => {
    if (mesh !== undefined) {
      await mesh.disconnect();
      mesh = undefined;
    }
    for (const db of openDbs.splice(0)) db.close();
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  return {
    openDbs,
    get mesh() {
      return mesh;
    },
    set mesh(value: typeof mesh) {
      mesh = value;
    },
    makePaths,
  };
}
