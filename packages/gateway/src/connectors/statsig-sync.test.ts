import { describe, expect, test } from "bun:test";

import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createStatsigSyncable, STATSIG_MAX_PAGES, STATSIG_PAGE_SIZE } from "./statsig-sync.ts";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

function gate(id: string, type = "PERMANENT") {
  return {
    id,
    name: id,
    description: `gate ${id}`,
    isEnabled: true,
    type,
    typeReason: "NONE",
    tags: ["web"],
    createdTime: 1_700_000_000_000,
    lastModifiedTime: 1_700_000_500_000,
    creatorEmail: "alice@example.com",
    lastModifierEmail: "bob@example.com",
    archivedAt: null,
    permalink: `https://console.statsig.com/x/gates/${id}`,
  };
}
const config = (id: string) => ({ ...gate(id), isEnabled: false });
const experiment = (id: string) => ({
  id,
  name: id,
  status: "active",
  hypothesis: "h",
  tags: [],
  createdTime: 1,
  lastModifiedTime: 2,
  creatorEmail: "carol@example.com",
});

type Lists = { gates: unknown; dynamic_configs: unknown; experiments: unknown };

function setup() {
  const db = createMemoryIndexDb();
  const base = syncTestContext(
    db,
    createStubVault({ "statsig.api_key": "console-key" }),
    "statsig",
  );
  const ctx = {
    ...base,
    rateLimiter: { ...base.rateLimiter, acquire: async () => {} },
  } as unknown as typeof base;
  const headers: Headers[] = [];
  const urls: string[] = [];
  const run = (route: (url: URL) => Response) =>
    createStatsigSyncable({
      fetchImpl: async (u: string, init?: RequestInit) => {
        urls.push(u);
        headers.push(new Headers(init?.headers));
        return route(new URL(u));
      },
    }).sync(ctx, null);
  const lists = (l: Lists) => (url: URL) => {
    const kind = url.pathname.replace("/console/v1/", "") as keyof Lists;
    const body = l[kind];
    return body instanceof Response ? body : json(body);
  };
  const rows = (type: string) =>
    (
      db
        .query(
          "SELECT external_id, metadata, url FROM item WHERE service = 'statsig' AND type = ? ORDER BY 1",
        )
        .all(type) as { external_id: string; metadata: string; url: string | null }[]
    ).map((r) => ({
      id: r.external_id,
      meta: JSON.parse(r.metadata) as Record<string, unknown>,
      url: r.url,
    }));
  const raw = () => JSON.stringify(db.query("SELECT * FROM item WHERE service = 'statsig'").all());
  return { run, lists, rows, raw, headers, urls };
}

const page = (data: unknown[], nextPage: unknown = null) => ({
  message: "ok",
  data,
  pagination: { nextPage },
});

describe("statsig sync", () => {
  test("gates and dynamic configs are feature flags by kind; experiments are experiments", async () => {
    const s = setup();
    await s.run(
      s.lists({
        gates: page([gate("g1", "STALE")]),
        dynamic_configs: page([config("c1")]),
        experiments: page([experiment("e1")]),
      }),
    );
    expect(s.rows("feature_flag").map((r) => r.id)).toEqual(["dynamic_config:c1", "gate:g1"]);
    expect(s.rows("feature_flag")[1]).toMatchObject({
      meta: {
        kind: "gate",
        id: "g1",
        enabled: true,
        statsig_type: "STALE",
        tags: ["web"],
        archived: false,
        updated_at: 1_700_000_500_000,
      },
      url: "https://console.statsig.com/x/gates/g1",
    });
    expect(s.rows("experiment")[0]).toMatchObject({
      id: "e1",
      meta: { status: "active", hypothesis: "h" },
    });
    expect(s.raw()).not.toContain("@example.com");
    expect(s.headers[0]?.get("STATSIG-API-KEY")).toBe("console-key");
    expect(s.headers[0]?.get("STATSIG-API-VERSION")).toBe("20240601");
  });

  test("pages until a short page, or until nextPage is null", async () => {
    const s = setup();
    const full = Array.from({ length: STATSIG_PAGE_SIZE }, (_, i) => gate(`g${String(i)}`));
    await s.run((url) => {
      if (url.pathname.endsWith("/gates")) {
        return json(url.searchParams.get("page") === "1" ? page(full, 2) : page([gate("last")]));
      }
      return json(page([]));
    });
    expect(s.rows("feature_flag")).toHaveLength(STATSIG_PAGE_SIZE + 1);
    expect(s.urls.filter((u) => u.includes("/gates"))).toHaveLength(2);
  });

  test("never-ending pagination stops at the page cap and prunes nothing", async () => {
    const s = setup();
    await s.run(
      s.lists({ gates: page([gate("old")]), dynamic_configs: page([]), experiments: page([]) }),
    );
    const full = Array.from({ length: STATSIG_PAGE_SIZE }, (_, i) => gate(`g${String(i)}`));
    const r = await s.run((url) =>
      json(url.pathname.endsWith("/gates") ? page(full, 99) : page([])),
    );
    expect(s.urls.filter((u) => u.includes("/gates"))).toHaveLength(1 + STATSIG_MAX_PAGES);
    expect(s.rows("feature_flag").map((x) => x.id)).toContain("gate:old");
    expect(r.truncated).toBe("page cap");
  });

  test("configs capped while gates are complete: gates prune under gate: only", async () => {
    const s = setup();
    await s.run(
      s.lists({
        gates: page([gate("g1"), gate("g2")]),
        dynamic_configs: page([config("c1")]),
        experiments: page([]),
      }),
    );
    const full = Array.from({ length: STATSIG_PAGE_SIZE }, (_, i) => config(`n${String(i)}`));
    await s.run((url) =>
      json(
        url.pathname.endsWith("/gates")
          ? page([gate("g1")])
          : url.pathname.endsWith("/dynamic_configs")
            ? page(full, 2)
            : page([]),
      ),
    );
    const ids = s.rows("feature_flag").map((x) => x.id);
    expect(ids).not.toContain("gate:g2");
    expect(ids).toContain("dynamic_config:c1");
  });

  test("HTML or a body without data is an error and keeps the previous items", async () => {
    for (const bad of [() => new Response("<html>"), () => json({})]) {
      const s = setup();
      await s.run(
        s.lists({ gates: page([gate("g1")]), dynamic_configs: page([]), experiments: page([]) }),
      );
      await expect(s.run(bad)).rejects.toThrow("statsig: response is not a list page");
      expect(s.rows("feature_flag").map((x) => x.id)).toEqual(["gate:g1"]);
    }
  });

  test("401 is UnauthenticatedError; 429 is RateLimitError", async () => {
    const s = setup();
    await expect(s.run(() => json({}, 401))).rejects.toBeInstanceOf(UnauthenticatedError);
    await expect(s.run(() => json({}, 429, { "retry-after": "30" }))).rejects.toBeInstanceOf(
      RateLimitError,
    );
  });

  test("no API key is a no-op", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "statsig");
    const r = await createStatsigSyncable({ fetchImpl: async () => json({}, 500) }).sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
  });
});

describe("statsig review fixes", () => {
  test("a failing experiments list does not stop gates indexing, and prunes no experiment", async () => {
    const s = setup();
    await s.run(
      s.lists({
        gates: page([gate("g1")]),
        dynamic_configs: page([]),
        experiments: page([experiment("e1")]),
      }),
    );
    const r = await s.run((url) =>
      url.pathname.endsWith("/experiments")
        ? json({}, 404)
        : json(page(url.pathname.endsWith("/gates") ? [gate("g1"), gate("g2")] : [])),
    );
    expect(s.rows("feature_flag").map((x) => x.id)).toEqual(["gate:g1", "gate:g2"]);
    expect(s.rows("experiment").map((x) => x.id)).toEqual(["e1"]);
    expect(r.truncated).toBe("experiments unread");
  });
});
