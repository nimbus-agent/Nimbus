import { describe, expect, test } from "bun:test";

import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { BACKSTAGE_PAGE_MAX_BYTES, createBackstageSyncable } from "./backstage-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";

const BASE = "https://backstage.example";

type Reply = { status: number; body: string; headers?: Record<string, string> };

function comp(name: string, namespace = "default", extra: Record<string, unknown> = {}) {
  return {
    apiVersion: "backstage.io/v1alpha1",
    kind: "Component",
    metadata: {
      name,
      namespace,
      annotations: { "github.com/project-slug": `acme/${name}` },
    },
    spec: { owner: "group:payments-team", type: "service", lifecycle: "production" },
    ...extra,
  };
}

function page(items: unknown[], nextCursor?: string): Reply {
  return {
    status: 200,
    body: JSON.stringify({ items, pageInfo: nextCursor === undefined ? {} : { nextCursor } }),
  };
}

function setup(replies: Reply[], secrets: Record<string, string> = {}) {
  const db = createMemoryIndexDb();
  const vault = createStubVault({
    "backstage.base_url": BASE,
    "backstage.token": "tok",
    ...secrets,
  });
  const ctx = syncTestContext(db, vault, "backstage");
  const urls: string[] = [];
  const auth: (string | null)[] = [];
  let i = 0;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    urls.push(url);
    auth.push(new Headers(init?.headers).get("authorization"));
    const r = replies[Math.min(i, replies.length - 1)] as Reply;
    i += 1;
    return new Response(r.body, { status: r.status, headers: r.headers ?? {} });
  };
  const syncable = createBackstageSyncable({ fetchImpl });
  const items = () =>
    db
      .query("SELECT external_id FROM item WHERE service = 'backstage' ORDER BY external_id")
      .all()
      .map((r) => (r as { external_id: string }).external_id);
  return { db, ctx, syncable, urls, auth, items };
}

describe("backstage sync", () => {
  test("page 1 asks for three kinds as separate filters; page 2 sends only the cursor", async () => {
    const s = setup([page([comp("pay")], "c2=="), page([comp("web")])]);
    const r = await s.syncable.sync(s.ctx, null);
    const p1 = new URL(s.urls[0] as string);
    expect(p1.pathname).toBe("/api/catalog/entities/by-query");
    expect(p1.searchParams.getAll("filter")).toEqual([
      "kind=component",
      "kind=system",
      "kind=group",
    ]);
    const p2 = new URL(s.urls[1] as string);
    expect(p2.searchParams.get("cursor")).toBe("c2==");
    expect(p2.searchParams.getAll("filter")).toEqual([]);
    expect(s.auth[0]).toBe("Bearer tok");
    expect(s.items()).toEqual(["component:default/pay", "component:default/web"]);
    expect(r.itemsUpserted).toBe(2);
    expect(r.hasMore).toBe(false);
    expect(r.truncated).toBeUndefined();
  });

  test("an entity gone from a complete run is pruned", async () => {
    const s = setup([page([comp("pay"), comp("web")])]);
    await s.syncable.sync(s.ctx, null);
    const t = setup([page([comp("pay")])]);
    const again = createBackstageSyncable({
      fetchImpl: async () => new Response(page([comp("pay")]).body, { status: 200 }),
    });
    const r = await again.sync(s.ctx, null);
    expect(s.items()).toEqual(["component:default/pay"]);
    expect(r.itemsDeleted).toBe(1);
    expect(t.items()).toEqual([]);
  });

  test("a repeated cursor stops: upserts, never prunes, says truncated", async () => {
    const s = setup([page([comp("old")])]);
    await s.syncable.sync(s.ctx, null);
    const loop = createBackstageSyncable({
      fetchImpl: async () => new Response(page([comp("pay")], "same").body, { status: 200 }),
    });
    const r = await loop.sync(s.ctx, null);
    expect(s.items()).toEqual(["component:default/old", "component:default/pay"]);
    expect(r.truncated).toBe("repeated cursor");
    expect(r.itemsDeleted).toBe(0);
    expect(r.hasMore).toBe(false);
  });

  test("401 is UnauthenticatedError and nothing is written", async () => {
    const s = setup([{ status: 401, body: "no" }]);
    await expect(s.syncable.sync(s.ctx, null)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(s.items()).toEqual([]);
  });

  test("429 is RateLimitError with the Retry-After date", async () => {
    const s = setup([{ status: 429, body: "", headers: { "retry-after": "120" } }]);
    const before = Date.now();
    const err = await s.syncable.sync(s.ctx, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter.getTime()).toBeGreaterThanOrEqual(before + 110_000);
  });

  test("HTML, invalid JSON or a body without items is an error; the previous items stand", async () => {
    for (const body of ["<html>login</html>", "{}", '{"items":"x"}']) {
      const s = setup([page([comp("pay")])]);
      await s.syncable.sync(s.ctx, null);
      const bad = createBackstageSyncable({
        fetchImpl: async () => new Response(body, { status: 200 }),
      });
      await expect(bad.sync(s.ctx, null)).rejects.toThrow(
        "backstage: response is not a catalog page",
      );
      expect(s.items()).toEqual(["component:default/pay"]);
    }
  });

  test("a page over the byte cap is refused", async () => {
    const s = setup([{ status: 200, body: "x".repeat(BACKSTAGE_PAGE_MAX_BYTES + 1) }]);
    await expect(s.syncable.sync(s.ctx, null)).rejects.toThrow("backstage: page over the size cap");
  });

  test("an entity without a name or with oversized metadata is skipped and counted", async () => {
    const huge = comp("big", "default", {
      spec: { owner: "x".repeat(70_000), type: "service" },
    });
    const s = setup([page([comp("pay"), { ...comp("n"), metadata: {} }, huge])]);
    const r = await s.syncable.sync(s.ctx, null);
    expect(s.items()).toEqual(["component:default/pay"]);
    expect(r.dropped).toEqual({ undeclaredType: 0, malformed: 1, oversized: 1 });
  });

  test("an http base that is not this machine is refused before any request", async () => {
    const s = setup([page([])], { "backstage.base_url": "http://backstage.example" });
    await expect(s.syncable.sync(s.ctx, null)).rejects.toThrow(
      "backstage: base URL must be https (http only to this machine)",
    );
    expect(s.urls).toEqual([]);
    const local = setup([page([comp("pay")])], { "backstage.base_url": "http://localhost:7007" });
    await local.syncable.sync(local.ctx, null);
    expect(local.items()).toEqual(["component:default/pay"]);
  });

  test("a cross-origin redirect is refused", async () => {
    const s = setup([{ status: 302, body: "", headers: { location: "https://evil.example/x" } }]);
    await expect(s.syncable.sync(s.ctx, null)).rejects.toThrow("backstage: catalog request failed");
  });

  test("the stored item carries the mapped fields, not raw annotations", async () => {
    const s = setup([page([comp("pay", "Payments")])]);
    await s.syncable.sync(s.ctx, null);
    const row = s.db
      .query("SELECT title, url, metadata FROM item WHERE service = 'backstage'")
      .get() as { title: string; url: string; metadata: string };
    expect(row.title).toBe("pay");
    expect(row.url).toBe(`${BASE}/catalog/Payments/component/pay`);
    expect(JSON.parse(row.metadata)).toEqual({
      kind: "Component",
      namespace: "Payments",
      name: "pay",
      owner: "group:payments-team",
      system: null,
      lifecycle: "production",
      repos: ["github:acme/pay"],
    });
  });

  test("no credentials is a no-op", async () => {
    const s = setup([page([comp("pay")])], { "backstage.base_url": "", "backstage.token": "" });
    const r = await s.syncable.sync(s.ctx, null);
    expect(r.itemsUpserted).toBe(0);
    expect(s.urls).toEqual([]);
  });
});
