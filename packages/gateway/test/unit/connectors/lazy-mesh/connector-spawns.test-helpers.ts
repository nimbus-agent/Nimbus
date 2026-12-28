/**
 * What the `connector-spawns*.test.ts` files share.
 *
 * Each spawner that needs an access token takes the token getter as a parameter, and these tests
 * pass a fake. Do not `mock.module` a token module instead, here or in any other test: that
 * replaces it for every file sharing the process, for good. It broke unrelated tests twice, and
 * only where the file order put a spawn test first: a second spawn test on macOS, and on Linux
 * (2026-12-22) the connector sync tests, which then sent these fake tokens to their servers.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, expect, mock } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MeshSpawnContext, ServerSpec } from "../../../../src/connectors/lazy-mesh/slot.ts";
import {
  parseSandboxPolicy,
  SANDBOX_POLICY_ENV,
} from "../../../../src/platform/sandbox/sandbox-policy.ts";
import { createMockVault } from "../../../../src/vault/mock.ts";

/** The sandbox allowlist a captured spawn will actually run under, parsed the way the wrapper does. */
export function spawnedNetworkHosts(server: string): readonly string[] {
  const raw = capturedClients[0]?.servers[server]?.env[SANDBOX_POLICY_ENV];
  if (raw === undefined) throw new Error(`no sandbox policy on the ${server} spawn`);
  return parseSandboxPolicy(raw).permissions.network;
}

type CapturedClientArgs = {
  readonly id: string;
  readonly servers: Record<string, ServerSpec>;
};

export const capturedClients: CapturedClientArgs[] = [];

const realMastraMcp = { ...(await import("@mastra/mcp")) };

/**
 * Replaces `MCPClient` with one that only records how it was made. A replacement holds for the
 * whole process, so it is made when the calling file's tests begin and undone when they end.
 */
export function captureMcpClients(): void {
  beforeAll(() => {
    mock.module("@mastra/mcp", () => ({
      MCPClient: class MockMCPClient {
        readonly id: string;
        readonly servers: Record<string, ServerSpec>;
        constructor(args: { id: string; servers: Record<string, ServerSpec> }) {
          this.id = args.id;
          this.servers = args.servers;
          capturedClients.push({ id: args.id, servers: args.servers });
        }
        async connect(): Promise<void> {
          /* no-op */
        }
        async disconnect(): Promise<void> {
          /* no-op */
        }
        async getTools(): Promise<Record<string, unknown>> {
          return {};
        }
      },
    }));
  });
  afterAll(() => {
    mock.module("@mastra/mcp", () => realMastraMcp);
  });
  beforeEach(() => {
    capturedClients.length = 0;
    process.env["NIMBUS_TEST_LEAK_CANARY"] = "should-not-appear";
  });
}

/** The three ways a token getter can end: a token, an empty one, or a refresh that failed. */
export const tokenOf = (token: string) => async (): Promise<string> => token;
export const emptyToken = tokenOf("");
export const failingToken = async (): Promise<string> => {
  throw new Error("test-injected-failure");
};

type Calls = {
  clearLazyIdle: string[];
  setLazyClient: Array<{ key: string }>;
  scheduleLazyDisconnect: string[];
  bumpToolsEpoch: number;
};

type MeshWarning = { bindings: Record<string, unknown>; msg?: string | undefined };

export function makeCtx(opts?: {
  existingClient?: boolean;
  obsidianVaultPaths?: readonly string[];
  healthDb?: Database;
}): {
  ctx: MeshSpawnContext;
  calls: Calls;
  vault: ReturnType<typeof createMockVault>;
  warnings: MeshWarning[];
} {
  const vault = createMockVault();
  const calls: Calls = {
    clearLazyIdle: [],
    setLazyClient: [],
    scheduleLazyDisconnect: [],
    bumpToolsEpoch: 0,
  };
  const warnings: MeshWarning[] = [];
  const ctx: MeshSpawnContext = {
    vault,
    sandboxCwd: join(tmpdir(), "nimbus-spawns-test-sandbox"),
    obsidianVaultPaths: opts?.obsidianVaultPaths,
    ...(opts?.healthDb === undefined ? {} : { healthDb: opts.healthDb }),
    logger: {
      warn: (bindings: Record<string, unknown>, msg?: string) => {
        warnings.push({ bindings, msg });
      },
    },
    clearLazyIdle: (key: string) => calls.clearLazyIdle.push(key),
    getLazyClient: () => (opts?.existingClient === true ? ({} as never) : undefined),
    setLazyClient: (key: string) => calls.setLazyClient.push({ key }),
    bumpToolsEpoch: () => {
      calls.bumpToolsEpoch += 1;
    },
    scheduleLazyDisconnect: (key: string) => calls.scheduleLazyDisconnect.push(key),
  };
  return { ctx, calls, vault, warnings };
}

export function expectNoProcessEnvLeak(env: Record<string, string>): void {
  expect(env).not.toHaveProperty("NIMBUS_TEST_LEAK_CANARY");
}

export function expectBaselineHostEnv(env: Record<string, string>): void {
  if (process.env["PATH"] !== undefined) {
    expect(env).toHaveProperty("PATH");
  }
}
