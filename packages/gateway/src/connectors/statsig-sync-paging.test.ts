import { expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createStatsigSyncable } from "./statsig-sync.ts";

const gate = (id: string) => ({
  id,
  name: id,
  isEnabled: true,
  type: "PERMANENT",
  tags: [],
  lastModifiedTime: 1_700_000_000_000,
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

test("a short page with a nextPage is not the last page: the next page is read and nothing is pruned", async () => {
  const db = createMemoryIndexDb();
  const base = syncTestContext(db, createStubVault({ "statsig.api_key": "k" }), "statsig");
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  const gateUrls: string[] = [];
  const route = (u: string) => {
    const url = new URL(u);
    if (!url.pathname.endsWith("/gates")) return json({ data: [], pagination: { nextPage: null } });
    gateUrls.push(u);
    return url.searchParams.get("page") === "1"
      ? json({ data: [gate("a")], pagination: { nextPage: 2 } })
      : json({ data: [gate("b")], pagination: { nextPage: null } });
  };
  await createStatsigSyncable({ fetchImpl: async (u: string) => route(u) }).sync(ctx, null);
  expect(gateUrls).toHaveLength(2);
  const ids = db
    .query("SELECT external_id FROM item WHERE service = 'statsig' ORDER BY 1")
    .all()
    .map((r) => (r as { external_id: string }).external_id);
  expect(ids).toEqual(["gate:a", "gate:b"]);
});
