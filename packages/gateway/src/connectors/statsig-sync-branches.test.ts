// Statsig sync: the defensive field mapping and pagination edges the main suite does not reach
// (sparse rows, unsafe permalinks, pages without a pagination object, a thrown request).
import { describe, expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createStatsigSyncable, STATSIG_PAGE_SIZE } from "./statsig-sync.ts";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const done = (data: unknown[]) => ({ data, pagination: { nextPage: null } });

type Item = {
  id: string;
  title: string;
  url: string | null;
  modifiedAt: number;
  meta: Record<string, unknown>;
};

function setup() {
  const db = createMemoryIndexDb();
  const base = syncTestContext(db, createStubVault({ "statsig.api_key": "k" }), "statsig");
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  const urls: URL[] = [];
  const run = (route: (url: URL) => Response) =>
    createStatsigSyncable({
      fetchImpl: async (u: string) => {
        const url = new URL(u);
        urls.push(url);
        return route(url);
      },
    }).sync(ctx, null);
  const byList =
    (gates: unknown, configs: unknown, exps: unknown) =>
    (url: URL): Response => {
      if (url.pathname.endsWith("/gates")) return json(gates);
      if (url.pathname.endsWith("/dynamic_configs")) return json(configs);
      return json(exps);
    };
  const rows = (type: string): Item[] =>
    (
      db
        .query(
          "SELECT external_id, title, url, modified_at, metadata FROM item WHERE service = 'statsig' AND type = ? ORDER BY 1",
        )
        .all(type) as {
        external_id: string;
        title: string;
        url: string | null;
        modified_at: number;
        metadata: string;
      }[]
    ).map((r) => ({
      id: r.external_id,
      title: r.title,
      url: r.url,
      modifiedAt: r.modified_at,
      meta: JSON.parse(r.metadata) as Record<string, unknown>,
    }));
  return { run, byList, rows, urls };
}

describe("statsig sync — sparse rows", () => {
  test("a gate with only an id falls back to the id, created time or now, and null fields", async () => {
    const s = setup();
    const before = Date.now();
    await s.run(
      s.byList(
        done([
          { id: "bare" },
          { id: "created-only", createdTime: 1_600_000_000_000, tags: "web", archivedAt: 5 },
        ]),
        done([]),
        done([]),
      ),
    );
    const [bare, created] = s.rows("feature_flag");
    expect(bare).toMatchObject({
      id: "gate:bare",
      title: "bare",
      url: null,
      meta: {
        kind: "gate",
        name: "bare",
        description: null,
        enabled: false,
        statsig_type: null,
        type_reason: null,
        tags: [],
        created_at: null,
        updated_at: null,
        archived: false,
      },
    });
    expect(bare?.modifiedAt).toBeGreaterThanOrEqual(before);
    expect(created).toMatchObject({
      id: "gate:created-only",
      modifiedAt: 1_600_000_000_000,
      meta: { tags: [], created_at: 1_600_000_000_000, archived: true },
    });
  });

  test("non-object rows and rows without an id are skipped in every list", async () => {
    const s = setup();
    const r = await s.run(
      s.byList(
        done(["text", null, { name: "no id" }, { id: "" }, { id: "g1" }]),
        done([42, { id: "c1" }]),
        done([[], { name: "no id" }, { id: "e1" }]),
      ),
    );
    expect(s.rows("feature_flag").map((x) => x.id)).toEqual(["dynamic_config:c1", "gate:g1"]);
    expect(s.rows("experiment").map((x) => x.id)).toEqual(["e1"]);
    expect(r.itemsUpserted).toBe(3);
  });

  test("an experiment with only an id has null status and hypothesis, timed by createdTime or now", async () => {
    const s = setup();
    const before = Date.now();
    await s.run(
      s.byList(
        done([]),
        done([]),
        done([
          { id: "e-bare" },
          { id: "e-created", name: "Named", createdTime: 7, tags: [1, "x"] },
        ]),
      ),
    );
    const [bare, created] = s.rows("experiment");
    expect(bare).toMatchObject({
      id: "e-bare",
      title: "e-bare",
      meta: { name: "e-bare", status: null, hypothesis: null, tags: [], updated_at: null },
    });
    expect(bare?.modifiedAt).toBeGreaterThanOrEqual(before);
    expect(created).toMatchObject({
      id: "e-created",
      title: "Named",
      modifiedAt: 7,
      meta: { tags: ["x"], created_at: 7 },
    });
  });

  test("only an https console.statsig.com permalink is kept as the item url", async () => {
    const s = setup();
    await s.run(
      s.byList(
        done([
          { id: "ok", permalink: "https://console.statsig.com/p/gates/ok" },
          { id: "http", permalink: "http://console.statsig.com/p/gates/http" },
          { id: "other-host", permalink: "https://evil.example/gates/x" },
          { id: "not-a-url", permalink: "not a url" },
          { id: "number", permalink: 5 },
        ]),
        done([]),
        done([]),
      ),
    );
    const urls = Object.fromEntries(s.rows("feature_flag").map((r) => [r.id, r.url]));
    expect(urls).toEqual({
      "gate:http": null,
      "gate:not-a-url": null,
      "gate:number": null,
      "gate:ok": "https://console.statsig.com/p/gates/ok",
      "gate:other-host": null,
    });
  });
});

describe("statsig sync — pages and requests", () => {
  test("without a pagination object a full page reads on and a short page ends the list", async () => {
    const s = setup();
    const full = Array.from({ length: STATSIG_PAGE_SIZE }, (_, i) => ({ id: `g${String(i)}` }));
    await s.run((url) => {
      if (!url.pathname.endsWith("/gates")) return json({ data: [] });
      return json({ data: url.searchParams.get("page") === "1" ? full : [{ id: "tail" }] });
    });
    expect(s.urls.filter((u) => u.pathname.endsWith("/gates"))).toHaveLength(2);
    expect(s.rows("feature_flag")).toHaveLength(STATSIG_PAGE_SIZE + 1);
    // An empty page without pagination ends each other list after one request.
    expect(s.urls.filter((u) => u.pathname.endsWith("/experiments"))).toHaveLength(1);
  });

  test("an empty-string nextPage ends the list", async () => {
    const s = setup();
    await s.run((url) =>
      json({
        data: url.pathname.endsWith("/gates") ? [{ id: "g1" }] : [],
        pagination: { nextPage: "" },
      }),
    );
    expect(s.urls.filter((u) => u.pathname.endsWith("/gates"))).toHaveLength(1);
    expect(s.rows("feature_flag").map((r) => r.id)).toEqual(["gate:g1"]);
  });

  test("a thrown request on one list leaves it unread; on every list the run fails", async () => {
    const s = setup();
    const r = await s.run((url) => {
      if (url.pathname.endsWith("/dynamic_configs")) throw new TypeError("network down");
      return json(done(url.pathname.endsWith("/gates") ? [{ id: "g1" }] : []));
    });
    expect(r.truncated).toBe("dynamic_configs unread");
    expect(s.rows("feature_flag").map((x) => x.id)).toEqual(["gate:g1"]);

    await expect(
      s.run(() => {
        throw new TypeError("network down");
      }),
    ).rejects.toThrow("statsig: request failed");
  });

  test("the default options read no network when no API key is stored", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({ "statsig.api_key": "   " }), "statsig");
    const r = await createStatsigSyncable().sync(ctx, null);
    expect(r).toMatchObject({ itemsUpserted: 0, itemsDeleted: 0, hasMore: false });
  });
});
