import { afterEach, expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createLaunchdarklySyncable } from "./launchdarkly-sync.ts";

// Every test here replaces globalThis.fetch; restore it so later files in the same process
// (the HTTP-server tests) reach real local servers, not this fake.
const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup(flagsStatus: number) {
  const db = createMemoryIndexDb();
  const base = syncTestContext(
    db,
    createStubVault({ "launchdarkly.token": "tok" }),
    "launchdarkly",
  );
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  let segmentsServed = ["vip", "beta"];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(urlFromFetchInput(input));
    if (url.pathname === "/api/v2/projects") return json({ items: [{ key: "web" }] });
    if (url.pathname === "/api/v2/flags/web") {
      return flagsStatus === 200
        ? json({
            items: [
              {
                key: "f1",
                name: "F1",
                environments: { production: { on: true, lastModified: 1 } },
              },
            ],
          })
        : json({}, flagsStatus);
    }
    if (url.pathname === "/api/v2/projects/web/environments") {
      return json({ items: [{ key: "production" }], totalCount: 1 });
    }
    if (url.pathname === "/api/v2/segments/web/production") {
      return json({ items: segmentsServed.map((key) => ({ key, name: key })) });
    }
    if (url.pathname.endsWith("/experiments")) return json({ items: [] });
    return json({}, 404);
  }) as typeof fetch;
  const segments = () =>
    (
      db.query("SELECT external_id FROM item WHERE type = 'segment' ORDER BY 1").all() as {
        external_id: string;
      }[]
    ).map((r) => r.external_id);
  return {
    ctx,
    segments,
    serve: (keys: string[]) => {
      segmentsServed = keys;
    },
  };
}

describeWithFetchRestore("LaunchDarkly sync → segment pass", () => {
  test("the sync indexes the segments of the environments its flags name, and prunes on a complete read", async () => {
    const s = setup(200);
    const sync = createLaunchdarklySyncable({
      ensureLaunchdarklyMcpRunning: async () => {},
      catalog: true,
    });
    await sync.sync(s.ctx, null);
    expect(s.segments()).toEqual(["web:production:beta", "web:production:vip"]);
    s.serve(["vip"]);
    await sync.sync(s.ctx, null);
    expect(s.segments()).toEqual(["web:production:vip"]);
  });

  test("a failed flag read prunes no segment", async () => {
    const ok = setup(200);
    const sync = createLaunchdarklySyncable({
      ensureLaunchdarklyMcpRunning: async () => {},
      catalog: true,
    });
    await sync.sync(ok.ctx, null);
    const failing = setup(500);
    failing.serve([]);
    await sync.sync(ok.ctx, null);
    expect(ok.segments()).toHaveLength(2);
  });
});

test("the sync reports the pass's deletions", async () => {
  const s = setup(200);
  const sync = createLaunchdarklySyncable({
    ensureLaunchdarklyMcpRunning: async () => {},
    catalog: true,
  });
  await sync.sync(s.ctx, null);
  s.serve(["vip"]);
  const r = await sync.sync(s.ctx, null);
  expect(r.itemsDeleted).toBe(1);
});
