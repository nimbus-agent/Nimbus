// Phase 8 S4c: the Databricks usage companion goes with the Databricks connector, in both removal paths; it has no
// keys of its own, so removing it alone removes only its lines.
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

const register = (id: string) =>
  fixture.localIndex.ensureConnectorSchedulerRegistration(id, 60_000, 1_700_000_000_000);

function ctx(serviceId: string, unregistered: string[]): ConnectorRpcHandlerContext {
  return {
    rec: { serviceId },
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

async function seed(): Promise<void> {
  await fixture.vault.set("databricks.host", "https://dbc-1.cloud.databricks.com");
  await fixture.vault.set("databricks.token", "dapi-x");
}

describe("removing databricks", () => {
  test("also unregisters databricks_usage and clears the keys, so boot would not register it again", async () => {
    register("databricks");
    register("databricks_usage");
    await seed();
    expect(await isConnectorConfigured(fixture.vault, "databricks_usage")).toBe(true);
    const unregistered: string[] = [];
    await handleConnectorRemove(ctx("databricks", unregistered));
    expect(unregistered).toEqual(expect.arrayContaining(["databricks", "databricks_usage"]));
    expect(await isConnectorConfigured(fixture.vault, "databricks_usage")).toBe(false);
  });

  test("an interrupted removal finishes at startup", async () => {
    register("databricks");
    await seed();
    writeRemoveIntent(fixture.localIndex.getDatabase(), "databricks");
    expect(await resumePendingRemovals(fixture.vault, fixture.localIndex)).toContain("databricks");
    expect(await fixture.vault.get("databricks.token")).toBeNull();
  });
});

describe("removing databricks_usage alone", () => {
  test("keeps the Databricks connector's keys", async () => {
    register("databricks_usage");
    await seed();
    await handleConnectorRemove(ctx("databricks_usage", []));
    expect(await fixture.vault.get("databricks.token")).toBe("dapi-x");
  });
});

describe("databricks_usage configured check", () => {
  test("needs both the host and the token", async () => {
    await fixture.vault.set("databricks.host", "https://dbc-1.cloud.databricks.com");
    expect(await isConnectorConfigured(fixture.vault, "databricks_usage")).toBe(false);
    await fixture.vault.set("databricks.token", "  ");
    expect(await isConnectorConfigured(fixture.vault, "databricks_usage")).toBe(false);
  });
});
