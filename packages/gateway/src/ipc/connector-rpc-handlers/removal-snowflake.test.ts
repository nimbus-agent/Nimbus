// Phase 8 S4b: removing the Snowflake usage companion takes its key pair with it, so a restart never re-registers it
// (index-boot registers it while the key pair is configured), and a co-existing MCP connector keeps its account.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { writeRemoveIntent } from "../../connectors/remove-intent.ts";
import { isConnectorConfigured } from "../../sync/connector-configured.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { handleConnectorRemove, resumePendingRemovals } from "./removal.ts";

let fixture: RpcFixture;
beforeEach(() => {
  fixture = createRpcFixture();
});
afterEach(() => {
  fixture.cleanup();
});

async function seed(entries: Record<string, string>): Promise<void> {
  for (const [k, v] of Object.entries(entries)) await fixture.vault.set(k, v);
}

const KEY_PAIR = {
  "snowflake.account": "xy12345",
  "snowflake.user": "cost_reader",
  "snowflake.private_key": "-----BEGIN PRIVATE KEY-----",
};

function ctx(service: string, unregistered: string[]): ConnectorRpcHandlerContext {
  return {
    rec: { serviceId: service },
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: {
      unregister: (id: string): void => void unregistered.push(id),
      syncableFor: (): undefined => undefined,
    } as unknown as ConnectorRpcHandlerContext["syncScheduler"],
    connectorMesh: undefined,
    notify: fixture.notify,
  };
}

const register = (id: string) =>
  fixture.localIndex.ensureConnectorSchedulerRegistration(id, 60_000, 1_700_000_000_000);

describe("removing snowflake_usage", () => {
  test("deletes the key pair and the account when no MCP token remains; boot would not re-register it", async () => {
    register("snowflake_usage");
    await seed(KEY_PAIR);
    const unregistered: string[] = [];
    const hit = await handleConnectorRemove(ctx("snowflake_usage", unregistered));
    expect(unregistered).toContain("snowflake_usage");
    for (const k of Object.keys(KEY_PAIR)) expect(await fixture.vault.get(k)).toBeNull();
    expect(hit.value).toMatchObject({ ok: true });
    expect(await isConnectorConfigured(fixture.vault, "snowflake_usage")).toBe(false);
  });

  test("keeps the account (and the token) when the MCP connector still has a token", async () => {
    register("snowflake_usage");
    await seed({ ...KEY_PAIR, "snowflake.oauth_token": "tok" });
    await handleConnectorRemove(ctx("snowflake_usage", []));
    expect(await fixture.vault.get("snowflake.user")).toBeNull();
    expect(await fixture.vault.get("snowflake.private_key")).toBeNull();
    expect(await fixture.vault.get("snowflake.account")).toBe("xy12345");
    expect(await fixture.vault.get("snowflake.oauth_token")).toBe("tok");
  });

  test("an interrupted removal finishes the same way at startup", async () => {
    register("snowflake_usage");
    await seed(KEY_PAIR);
    writeRemoveIntent(fixture.localIndex.getDatabase(), "snowflake_usage");
    expect(await resumePendingRemovals(fixture.vault, fixture.localIndex)).toContain(
      "snowflake_usage",
    );
    for (const k of Object.keys(KEY_PAIR)) expect(await fixture.vault.get(k)).toBeNull();
  });
});

describe("removing snowflake", () => {
  test("also unregisters the usage companion and clears every snowflake key", async () => {
    register("snowflake");
    register("snowflake_usage");
    await seed({ ...KEY_PAIR, "snowflake.oauth_token": "tok" });
    const unregistered: string[] = [];
    await handleConnectorRemove(ctx("snowflake", unregistered));
    expect(unregistered).toEqual(expect.arrayContaining(["snowflake", "snowflake_usage"]));
    for (const k of [...Object.keys(KEY_PAIR), "snowflake.oauth_token"]) {
      expect(await fixture.vault.get(k)).toBeNull();
    }
  });
});
