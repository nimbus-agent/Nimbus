/** `ensureMicrosoftBundleMcp` starts only the Microsoft connectors that are signed in (B84). */
import { expect, test } from "bun:test";
import { join } from "node:path";

import type { MCPClient } from "@mastra/mcp";

import { MICROSOFT_OAUTH_CLIENT_ID_HELP } from "../../auth/oauth-env-help-messages.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { createMockVault } from "../../vault/mock.ts";
import { getConnectorHealth } from "../health.ts";
import { ensureMicrosoftBundleMcp } from "./connector-spawns.ts";
import type { MeshSpawnContext } from "./slot.ts";

/** The env of each connector the bundle starts, with `keys` in the Vault. */
async function spawned(
  keys: Record<string, string>,
  getToken: Parameters<typeof ensureMicrosoftBundleMcp>[1],
  healthDb?: MeshSpawnContext["healthDb"],
): Promise<Record<string, { env: Record<string, string> }>> {
  const vault = createMockVault();
  for (const [key, value] of Object.entries(keys)) await vault.set(key, value);
  const created: MCPClient[] = [];
  const log = (): void => {};
  const ctx: MeshSpawnContext = {
    vault,
    ...(healthDb === undefined ? {} : { healthDb }),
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
  await ensureMicrosoftBundleMcp(ctx, getToken);
  // The real client keeps its specs on `serverConfigs`, the mock other files install on `servers`.
  type Specs = Record<string, { env: Record<string, string> }>;
  const client = created[0] as unknown as { serverConfigs?: Specs; servers?: Specs } | undefined;
  return client?.serverConfigs ?? client?.servers ?? {};
}

/** The connectors the bundle starts with `keys` in the Vault. */
async function started(...keys: string[]): Promise<string[]> {
  const values = Object.fromEntries(keys.map((key) => [key, '{"accessToken":"x"}']));
  return Object.keys(await spawned(values, async () => "token")).toSorted();
}

test("a removed connector, whose own key is gone, is not started with the others' token", async () => {
  expect(await started("microsoft.oauth", "onedrive.oauth")).toEqual(["onedrive"]);
});

test("a shared key from before own keys starts all three", async () => {
  expect(await started("microsoft.oauth")).toEqual(["onedrive", "outlook", "teams"]);
});

test("a connector's own sign-in starts it without a shared key", async () => {
  expect(await started("onedrive.oauth")).toEqual(["onedrive"]);
});

test("with no Microsoft sign-in nothing is started", async () => {
  expect(await started()).toEqual([]);
});

test("each connector gets its own token; one that fails is left out and marked", async () => {
  const db = openMemoryIndexDatabase();
  const servers = await spawned(
    { "onedrive.oauth": "{}", "outlook.oauth": "{}", "teams.oauth": "{}" },
    async (_vault, service) => {
      if (service === "outlook") throw new Error("invalid_grant: PROVIDER TEXT");
      return `token-${service}`;
    },
    db,
  );
  expect(Object.keys(servers).toSorted()).toEqual(["onedrive", "teams"]);
  expect(servers["onedrive"]?.env["MICROSOFT_OAUTH_ACCESS_TOKEN"]).toBe("token-onedrive");
  expect(servers["teams"]?.env["MICROSOFT_OAUTH_ACCESS_TOKEN"]).toBe("token-teams");
  const error = getConnectorHealth(db, "outlook").lastError ?? "";
  expect(error).toContain("nimbus connector auth");
  expect(error).not.toContain("PROVIDER TEXT");
  expect(getConnectorHealth(db, "onedrive").lastError ?? "").toBe("");
});

test("a missing client id is named, and no provider is blamed for it", async () => {
  const db = openMemoryIndexDatabase();
  await spawned(
    { "outlook.oauth": "{}" },
    async () => {
      throw new Error(MICROSOFT_OAUTH_CLIENT_ID_HELP);
    },
    db,
  );
  const error = getConnectorHealth(db, "outlook").lastError ?? "";
  expect(error).toContain("NIMBUS_OAUTH_MICROSOFT_CLIENT_ID is not set");
  expect(error).not.toContain("provider");
});
