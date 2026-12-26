import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMockVault } from "../../vault/mock.ts";
import { ensureMondayMcp } from "./connector-spawns.ts";
import { LAZY_MESH } from "./keys.ts";
import type { MeshSpawnContext, ServerSpec } from "./slot.ts";

const CANARY = "NIMBUS_TEST_LEAK_CANARY";

afterEach(() => {
  delete process.env[CANARY];
});

function mesh(running: boolean) {
  const vault = createMockVault();
  const spawned: Record<string, ServerSpec>[] = [];
  const slots: string[] = [];
  const ctx: MeshSpawnContext = {
    vault,
    sandboxCwd: join(tmpdir(), "nimbus-monday-spawn-test"),
    obsidianVaultPaths: undefined,
    logger: { warn: () => {} },
    clearLazyIdle: () => {},
    getLazyClient: () => (running ? ({} as never) : undefined),
    setLazyClient: (key: string) => slots.push(key),
    bumpToolsEpoch: () => {},
    scheduleLazyDisconnect: () => {},
    createMcpClient: (_id: string, servers: Record<string, ServerSpec>) => {
      spawned.push(servers);
      return {} as never;
    },
  };
  return { ctx, vault, spawned, slots };
}

describe("ensureMondayMcp", () => {
  test("starts nothing without a token", async () => {
    const { ctx, spawned } = mesh(false);
    await ensureMondayMcp(ctx);
    expect(spawned).toEqual([]);
  });

  test("the child gets the token and nothing else of the gateway's environment (I1)", async () => {
    process.env[CANARY] = "should-not-appear";
    const { ctx, vault, spawned, slots } = mesh(false);
    await vault.set("monday.api_token", "invented");
    await ensureMondayMcp(ctx);
    expect(slots).toEqual([LAZY_MESH.monday]);
    expect(spawned[0]?.["monday"]?.args[5]).toBe("monday");
    expect(spawned[0]?.["monday"]?.env["MONDAY_API_TOKEN"]).toBe("invented");
    expect(spawned[0]?.["monday"]?.env).not.toHaveProperty(CANARY);
  });

  test("does not start a second child beside a running one", async () => {
    const { ctx, vault, spawned } = mesh(true);
    await vault.set("monday.api_token", "invented");
    await ensureMondayMcp(ctx);
    expect(spawned).toEqual([]);
  });
});
