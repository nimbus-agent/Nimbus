import { afterEach, expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createLaunchdarklySyncable } from "./launchdarkly-sync.ts";

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function run(segmentBody: unknown) {
  const db = createMemoryIndexDb();
  const base = syncTestContext(db, createStubVault({ "launchdarkly.token": "t" }), "launchdarkly");
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const p = new URL(urlFromFetchInput(input)).pathname;
    if (p === "/api/v2/projects") return json({ items: [{ key: "web" }] });
    // Every flag archived: the active flag list is empty.
    if (p === "/api/v2/flags/web") return json({ items: [] });
    if (p === "/api/v2/projects/web/environments") return json({ items: [{ key: "production" }] });
    if (p === "/api/v2/segments/web/production") return json({ items: [segmentBody] });
    return json({ items: [] });
  }) as typeof fetch;
  const sync = createLaunchdarklySyncable({
    ensureLaunchdarklyMcpRunning: async () => {},
    catalog: true,
  });
  return sync
    .sync(ctx, null)
    .then(() =>
      (
        db.query("SELECT metadata FROM item WHERE type = 'segment'").all() as { metadata: string }[]
      ).map((r) => JSON.parse(r.metadata) as Record<string, unknown>),
    );
}

test("a project with no active flags still has its segments read, from its environment list", async () => {
  const rows = await run({ key: "vip", name: "VIP", included: [], excluded: [] });
  expect(rows.map((r) => r["key"])).toEqual(["vip"]);
});

test("context targets count toward a bounded segment's included and excluded counts", async () => {
  const rows = await run({
    key: "orgs",
    name: "Orgs",
    included: ["u1"],
    excluded: [],
    includedContexts: [{ contextKind: "organization", values: ["acme", "globex"] }],
    excludedContexts: [{ contextKind: "organization", values: ["initech"] }],
  });
  expect(rows[0]).toMatchObject({ included_count: 3, excluded_count: 1 });
  expect(JSON.stringify(rows)).not.toContain("acme");
});
