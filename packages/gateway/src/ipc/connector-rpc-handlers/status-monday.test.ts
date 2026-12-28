import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createStubVault } from "../../connectors/connector-sync-test-helpers.ts";
import { countCall, recordAccountUsage } from "../../index/connector-call-budget-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { isConnectorConfigured } from "../../sync/connector-configured.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { withConfiguredInstance } from "./status.ts";

describe("connector.status monday", () => {
  test("adds today's calls, the budget and the boards missing a column", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const day = new Date().toISOString().slice(0, 10);
    countCall(db, "monday", day);
    recordAccountUsage(db, "monday", day, { total: 10_000, consumption: 1, readAt: 1 });
    const ctx = { localIndex: new LocalIndex(db) } as unknown as ConnectorRpcHandlerContext;
    const hit = await withConfiguredInstance(ctx, {
      kind: "hit",
      value: { serviceId: "monday" },
    });
    expect(hit.value).toEqual({
      serviceId: "monday",
      callsToday: 1,
      dailyCallBudget: 2000,
      accountDailyLimit: 10_000,
      boardsWithoutColumns: [],
    });
  });
});

describe("monday.com configured", () => {
  const ALL = {
    "monday.api_token": "t",
    "monday.user_id": "1",
    "monday.base_url": "https://acme.monday.com",
  };

  test("needs the token, the user id and the address", async () => {
    expect(await isConnectorConfigured(createStubVault(ALL), "monday")).toBe(true);
    for (const key of Object.keys(ALL)) {
      const vault = createStubVault({ ...ALL, [key]: null });
      expect(await isConnectorConfigured(vault, "monday")).toBe(false);
    }
  });
});
