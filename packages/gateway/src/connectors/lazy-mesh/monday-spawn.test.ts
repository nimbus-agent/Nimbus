import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { ensureMondayMcp } from "./connector-spawns.ts";
import { LAZY_MESH } from "./keys.ts";
import { isServiceCredentialConfigured } from "./service-credential.ts";
import type { MeshSpawnContext, ServerSpec } from "./slot.ts";

const CANARY = "NIMBUS_TEST_LEAK_CANARY";

afterEach(() => {
  delete process.env[CANARY];
});

async function signIn(vault: NimbusVault): Promise<void> {
  await vault.set("monday.user_id", "42");
  await vault.set("monday.base_url", "https://acme.monday.com");
  await vault.set("monday.api_token", "invented");
}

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
    await signIn(vault);
    await ensureMondayMcp(ctx);
    expect(slots).toEqual([LAZY_MESH.monday]);
    expect(spawned[0]?.["monday"]?.args[5]).toBe("monday");
    expect(spawned[0]?.["monday"]?.env["MONDAY_API_TOKEN"]).toBe("invented");
    expect(spawned[0]?.["monday"]?.env).not.toHaveProperty(CANARY);
  });

  test("does not start a second child beside a running one", async () => {
    const { ctx, vault, spawned } = mesh(true);
    await signIn(vault);
    await ensureMondayMcp(ctx);
    expect(spawned).toEqual([]);
  });

  test("starts nothing on a token without its user and account, as the listing says", async () => {
    const { ctx, vault, spawned } = mesh(false);
    await vault.set("monday.api_token", "invented");
    await ensureMondayMcp(ctx);
    expect(spawned).toEqual([]);
    expect(await isServiceCredentialConfigured(vault, "monday", {})).toBe(false);
  });

  test("starts nothing with a token read before the slot was retired", async () => {
    const { ctx, vault, spawned } = mesh(false);
    await signIn(vault);
    let generation = 0;
    const get = vault.get.bind(vault);
    const reading: MeshSpawnContext = {
      ...ctx,
      slotGeneration: () => generation,
      vault: {
        ...vault,
        get: async (key: string) => {
          generation += 1;
          return await get(key);
        },
      },
    };
    await ensureMondayMcp(reading);
    expect(spawned).toEqual([]);
  });
});
