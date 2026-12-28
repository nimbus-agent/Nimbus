import { expect, test } from "bun:test";

import type { SyncContext } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createSplitSyncable } from "./split-sync.ts";

const ENV = { id: "e1", name: "Production" };
const DEFINITION = {
  name: "checkout",
  lastUpdateTime: 1000,
  killed: false,
  defaultRule: [{ treatment: "on", size: 100 }],
};

/** One workspace and one split; `environments` is the body of the environment list. */
async function rolloutFor(environments: unknown): Promise<unknown> {
  const db = createMemoryIndexDb();
  const ctx = {
    ...syncTestContext(db, createStubVault({ "split.api_key": "k" }), "split"),
    rateLimiter: { acquire: async () => {}, tryAcquire: async () => true, penalise: () => {} },
  } as unknown as SyncContext;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(urlFromFetchInput(input)).pathname;
    if (path.endsWith("/workspaces")) return Response.json({ objects: [{ id: "ws1" }] });
    if (path.includes("/environments/ws/")) return Response.json(environments);
    if (path.includes("/environments/")) return Response.json({ objects: [DEFINITION] });
    return Response.json({ objects: [{ name: "checkout" }] });
  }) as typeof fetch;
  await createSplitSyncable({ ensureSplitMcpRunning: async () => {} }).sync(ctx, null);
  const row = db.query("SELECT metadata FROM item WHERE service = 'split'").get() as {
    metadata: string;
  };
  return (JSON.parse(row.metadata) as Record<string, unknown>)["env_rollout_complete"];
}

describeWithFetchRestore("split rollout state is complete only for a fully read workspace", () => {
  test("every environment listed and read", async () => {
    expect(await rolloutFor({ objects: [ENV], totalCount: 1 })).toBe(true);
  });

  test("an environment with no id cannot be read", async () => {
    expect(await rolloutFor({ objects: [ENV, { name: "Staging" }] })).toBe(false);
  });

  test("the list says there are more environments than it returned", async () => {
    expect(await rolloutFor({ objects: [ENV], totalCount: 2 })).toBe(false);
  });

  test("the total is not a number", async () => {
    expect(await rolloutFor({ objects: [ENV], totalCount: "many" })).toBe(false);
  });
});
