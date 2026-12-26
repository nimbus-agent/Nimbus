import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import {
  feat,
  makeFeaturesPage,
  makeSyncable,
  makeTagsResponse,
  proj,
  STUB_VAULT_WITH_TOKEN,
} from "./testing/flagsmith-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describeWithFetchRestore("flagsmith-sync", () => {
  // ─── resolveProjects http_error → syncPassCursorHttpEmpty (line 158, 204–205)
  test("resolveProjects http_error returns cursor pass-through with existing cursor", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("Internal Server Error", { status: 500 }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const prevCursor = "prev-cursor-value";
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), prevCursor);

    // http_error → syncPassCursorHttpEmpty → cursor = incomingCursor ?? defaultCursor
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toBe(prevCursor);
    expectServiceItemCount(db, "flagsmith", 0);
  });

  // ─── resolveProjects http_error with null cursor → default cursor ──────────
  test("resolveProjects http_error with null cursor produces nimbus cursor", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(new Response("Bad Gateway", { status: 502 }))) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-flagsmith1:");
  });

  // ─── resolveProjects parse_error → syncPassCursorParseEmpty (line 205 false branch)
  test("resolveProjects parse_error returns nimbus cursor regardless of incoming cursor", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("not-valid-json", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(
      syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"),
      "any-old-cursor",
    );

    // parse_error → syncPassCursorParseEmpty → cursor = pass1Cursor()
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-flagsmith1:");
  });

  // ─── tags fetch http_error → empty tagMap (line 172 branch: kind !== "ok") ─
  test("tags http_error yields empty tagMap and features still upserted", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(13, "TagFail")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response("Forbidden", { status: 403 });
      }
      // features — 1 feature with a tag id that won't resolve (tagMap is empty)
      return new Response(makeFeaturesPage([feat("no-tag-resolve", { tags: [99] })], false), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    // Feature still gets upserted even though tags failed
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── features pagination: hasNext=true stops when features.length < PAGE_SIZE
  //     (line 182: !hasNext || features.length < PAGE_SIZE) ──────────────────
  test("feature pagination stops early when page has fewer items than PAGE_SIZE", async () => {
    const db = createMemoryIndexDb();
    let pagesFetched = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(14, "PaginateStop")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      // features endpoint — first call returns < PAGE_SIZE items but hasNext=true
      pagesFetched++;
      // PAGE_SIZE = 100; return only 3 items with hasNext=true → should stop
      const smallPage = [feat("f1"), feat("f2"), feat("f3")];
      return new Response(makeFeaturesPage(smallPage, true), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    // Only 1 page fetched because features.length (3) < PAGE_SIZE (100)
    expect(pagesFetched).toBe(1);
    expect(r.itemsUpserted).toBe(3);
  });

  // ─── features pagination: hasNext=false stops (line 182 !hasNext branch) ──
  test("feature pagination stops when hasNext is false", async () => {
    const db = createMemoryIndexDb();
    let pagesFetched = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(15, "PaginateEnd")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      pagesFetched++;
      return new Response(makeFeaturesPage([feat("only-one")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(pagesFetched).toBe(1);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── features http_error mid-pagination breaks loop (line 177-179) ─────────
  test("feature fetch http_error breaks pagination loop", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(16, "FeatErr")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      return new Response("Service Unavailable", { status: 503 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-flagsmith1:");
  });

  // ─── mapped feature null → skipped (line 140-141: mapped === null) ─────────
  test("features that map to null are skipped (name missing)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(17, "MapNull")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      // One feature with no "name" field → mapFlagsmithFeatureToItem returns null
      // One valid feature
      return new Response(makeFeaturesPage([{ type: "STANDARD" }, feat("valid-name")], false), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    // The nameless feature is skipped; only 1 upserted
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractFeaturesPage: results absent (line 116-118 branches) ──────────
  test("extractFeaturesPage: no results key yields empty features array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(18, "NoResults")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      // Response has no "results" key → features = []
      return new Response(JSON.stringify({ count: 0, next: null }), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── two projects accumulate bytes and upserted counts ────────────────────
  test("multiple projects accumulate itemsUpserted correctly", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(20, "P20"), proj(21, "P21")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      if (u.includes("/projects/20/")) {
        return new Response(makeFeaturesPage([feat("feat20a"), feat("feat20b")], false), {
          status: 200,
        });
      }
      // project 21
      return new Response(makeFeaturesPage([feat("feat21a")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(3);
    expectServiceItemCount(db, "flagsmith", 3);
  });
});
