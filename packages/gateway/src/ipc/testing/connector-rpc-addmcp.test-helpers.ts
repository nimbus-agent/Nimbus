import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/mesh.ts";
import type { ToolExecutor } from "../../engine/executor.ts";
import type { ReachRunner } from "../../extensions/extension-reach.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { ConnectorRpcError } from "../connector-rpc.ts";

export function reachRunner(opts: {
  platform: "linux" | "darwin" | "win32";
  fullyActive: boolean;
  scope?: "per_port" | "all_or_nothing";
  reason: string | null;
}): ReachRunner {
  const { scope } = opts;
  return {
    platform: opts.platform,
    isFullyActive: () => opts.fullyActive,
    degradedReason: () => opts.reason,
    ...(scope === undefined ? {} : { networkScope: () => scope }),
    canConfine: () => null,
  };
}

export const WIN_RUNNER = reachRunner({
  platform: "win32",
  fullyActive: true,
  scope: "all_or_nothing",
  reason: null,
});

// Never created on disk: the fake realpath knows these spellings and nothing else.
export const fakeRoot = join(tmpdir(), "nimbus-addmcp-fake");
export const dataDir = join(fakeRoot, "data");
export const configDir = join(fakeRoot, "config");
export const sandboxDir = join(fakeRoot, "sandbox");
export const notesDir = join(fakeRoot, "notes");
export const nodeBin = join(fakeRoot, "bin", "node");
export function fakeWhich(cmd: string): string | null {
  return cmd === "node" ? nodeBin : cmd;
}

export type GateResult = "proceed" | { status: "rejected"; reason: string };

export function stubExecutor(result: GateResult): {
  exec: ToolExecutor;
  calls: Array<{ type: string; payload: unknown }>;
} {
  const calls: Array<{ type: string; payload: unknown }> = [];
  const exec = {
    async gate(args: { type: string; payload?: unknown }): Promise<GateResult> {
      calls.push({ type: args.type, payload: args.payload });
      return result;
    },
  } as unknown as ToolExecutor;
  return { exec, calls };
}

/** The sandbox-leaf half of the mesh; the default stub reports every leaf already clean. */
export type SandboxSeam = Pick<
  LazyConnectorMesh,
  "ensureUserMcpSandboxClean" | "userMcpSandboxLeaf"
>;
export const CLEAN_SANDBOX: SandboxSeam = {
  ensureUserMcpSandboxClean: async () => true,
  userMcpSandboxLeaf: (id: string) => join(sandboxDir, `user_${id}`),
};

export type StoredRow = {
  command: string;
  args_json: string;
  read_paths_json: string;
  net_hosts_json: string;
  model_access: number;
};

export async function rpcErrorOf(p: Promise<unknown>): Promise<ConnectorRpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ConnectorRpcError) return e;
    throw e;
  }
  throw new Error("expected a ConnectorRpcError");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupConnectorRpcAddmcpTests() {
  let db: Database;

  let localIndex: LocalIndex;

  let vault: NimbusVault;

  const known = new Set([dataDir, configDir, sandboxDir, notesDir, nodeBin]);

  function fakeRealpath(p: string): string {
    if (known.has(p)) return p;
    throw new Error(`ENOENT: ${p}`);
  }

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
    vault = createMockVault();
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  });

  function opts(
    exec: ToolExecutor,
    registered: string[] = [],
    sandbox: SandboxSeam = CLEAN_SANDBOX,
  ) {
    return {
      // The fake paths are built with the host's `join`, so the host platform is the one they match.
      platform: process.platform,
      sandboxRunner: WIN_RUNNER,
      vault,
      localIndex,
      openUrl: async (_u: string): Promise<void> => {},
      syncScheduler: {
        register: (s: { serviceId: string }) => {
          registered.push(s.serviceId);
        },
      } as never,
      connectorMesh: {
        ensureUserMcpRunning: async () => {},
        userMcpProtectedRoots: () => [dataDir, configDir, sandboxDir],
        ensureUserMcpSandboxClean: (id: string) => sandbox.ensureUserMcpSandboxClean(id),
        releaseUserMcpGrantsUnlessRegistered: async () => true,
        userMcpSandboxLeaf: (id: string) => sandbox.userMcpSandboxLeaf(id),
      } as never,
      toolExecutor: exec,
      resolveCommand: fakeWhich,
      realpath: fakeRealpath,
    };
  }

  function rowOf(id: string): StoredRow | null {
    return db
      .query(
        "SELECT command, args_json, read_paths_json, net_hosts_json, model_access FROM user_mcp_connector WHERE service_id = ?",
      )
      .get(id) as StoredRow | null;
  }

  return {
    get db() {
      return db;
    },
    known,
    opts,
    rowOf,
  };
}
