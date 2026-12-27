import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlatformPaths } from "../../../platform/paths.ts";
import type { LazyConnectorMesh } from "../mesh.ts";
import type { LazyMcpSlot } from "../slot.ts";

interface FakeMcpClient {
  listTools(): Promise<Record<string, { execute?: (i: unknown, c?: unknown) => Promise<unknown> }>>;
  disconnect(): Promise<void>;
}

export function makeFakeMcpClient(opts: {
  tools?: Record<string, { execute?: (i: unknown, c?: unknown) => Promise<unknown> }>;
  listToolsThrows?: boolean;
  disconnectThrows?: boolean;
}): FakeMcpClient & { disconnectCalls: number; listToolsCalls: number } {
  let listToolsCalls = 0;
  let disconnectCalls = 0;
  const fake = {
    async listTools(): Promise<
      Record<string, { execute?: (i: unknown, c?: unknown) => Promise<unknown> }>
    > {
      listToolsCalls += 1;
      if (opts.listToolsThrows === true) {
        throw new Error("synthetic listTools failure");
      }
      return opts.tools ?? {};
    },
    async disconnect(): Promise<void> {
      disconnectCalls += 1;
      if (opts.disconnectThrows === true) {
        throw new Error("synthetic disconnect failure");
      }
    },
    get disconnectCalls(): number {
      return disconnectCalls;
    },
    get listToolsCalls(): number {
      return listToolsCalls;
    },
  };
  return fake;
}

export function asPrivate(m: LazyConnectorMesh): {
  filesystem: { listTools(): Promise<unknown>; disconnect(): Promise<void> };
  lazySlots: Map<string, LazyMcpSlot>;
} {
  return m as unknown as {
    filesystem: { listTools(): Promise<unknown>; disconnect(): Promise<void> };
    lazySlots: Map<string, LazyMcpSlot>;
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupMeshTests() {
  /**
   * Roots handed out by `makePaths()`, removed in `afterEach`. Without this the
   * suite leaked one temp directory per `makePaths()` call — 40 per run, on every
   * platform — because the root was never referenced again after construction.
   * Same family as #969, different cause: there was no cleanup at all here.
   */
  const createdRoots: string[] = [];

  function makePaths(): PlatformPaths {
    const root = mkdtempSync(join(tmpdir(), "nimbus-mesh-"));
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

  let mesh: LazyConnectorMesh | undefined;

  beforeEach(() => {
    mesh = undefined;
  });

  afterEach(async () => {
    if (mesh !== undefined) {
      try {
        await mesh.disconnect();
      } catch {
        /* ignore */
      }
      mesh = undefined;
    }
    // Remove after disconnect(), so nothing is still writing under the root.
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  return {
    makePaths,
    get mesh() {
      return mesh;
    },
    set mesh(value: typeof mesh) {
      mesh = value;
    },
  };
}
