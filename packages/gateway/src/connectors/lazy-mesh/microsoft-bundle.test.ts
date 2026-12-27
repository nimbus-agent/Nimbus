/** `ensureMicrosoftBundleMcp` starts only the Microsoft connectors that are signed in (B84). */
import { expect, test } from "bun:test";
import { join } from "node:path";

import type { MCPClient } from "@mastra/mcp";

import { createMockVault } from "../../vault/mock.ts";
import { ensureMicrosoftBundleMcp } from "./connector-spawns.ts";
import type { MeshSpawnContext } from "./slot.ts";

/** The connectors the bundle starts with `keys` in the Vault. */
async function started(...keys: string[]): Promise<string[]> {
  const vault = createMockVault();
  for (const key of keys) await vault.set(key, '{"accessToken":"x"}');
  const created: MCPClient[] = [];
  const log = (): void => {};
  const ctx: MeshSpawnContext = {
    vault,
    sandboxCwd: join(import.meta.dir, "sandbox-root-not-created"),
    logger: {
      warn: log,
      info: log,
      error: log,
      debug: log,
    } as unknown as MeshSpawnContext["logger"],
    clearLazyIdle: () => {},
    getLazyClient: () => undefined,
    setLazyClient: (_key, client) => {
      created.push(client);
    },
    bumpToolsEpoch: () => {},
    scheduleLazyDisconnect: () => {},
  };
  await ensureMicrosoftBundleMcp(ctx, async () => "token");
  // The real client keeps its specs on `serverConfigs`, the mock other files install on `servers`.
  const client = created[0] as unknown as
    | { serverConfigs?: Record<string, unknown>; servers?: Record<string, unknown> }
    | undefined;
  return Object.keys(client?.serverConfigs ?? client?.servers ?? {}).toSorted();
}

test("a removed connector, whose own key is gone, is not started with the others' token", async () => {
  expect(await started("microsoft.oauth", "onedrive.oauth")).toEqual(["onedrive"]);
});

test("a shared key from before own keys starts all three", async () => {
  expect(await started("microsoft.oauth")).toEqual(["onedrive", "outlook", "teams"]);
});

test("with no Microsoft sign-in nothing is started", async () => {
  expect(await started("onedrive.oauth")).toEqual([]);
});
