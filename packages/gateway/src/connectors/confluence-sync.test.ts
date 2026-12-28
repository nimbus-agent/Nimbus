import { expect, test } from "bun:test";

import { createConfluenceSyncable } from "./confluence-sync.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  EMPTY_NIMBUS_VAULT,
  expectServiceItemCount,
  type SyncTestFetchParams,
  silentSyncContextExtras,
  testConnectorSyncNoop,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { makeCtx, makeFetch } from "./testing/confluence-sync.test-helpers.ts";

describeWithFetchRestore("confluence-sync", () => {
  // -------------------------------------------------------------------------
  // Basic no-op: credentials missing
  // -------------------------------------------------------------------------
  testConnectorSyncNoop(
    "no-op when credentials missing",
    () => createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} }),
    EMPTY_NIMBUS_VAULT,
  );

  // -------------------------------------------------------------------------
  // No-op: empty base_url → wikiApiBase returns "" → syncNoopResult (line 275-276)
  // -------------------------------------------------------------------------
  test("no-op when base_url normalises to empty string", async () => {
    // normalizeAtlassianSiteBaseUrl strips slashes; "/" → "" → wikiApiBase → ""
    const ctxDb = createMemoryIndexDb();
    const ctx = {
      db: ctxDb,
      vault: createStubVault({
        "confluence.email": "u@example.com",
        "confluence.api_token": "tok",
        "confluence.base_url": "/",
      }),
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        ctxDb,
        createStubVault({
          "confluence.email": "u@example.com",
          "confluence.api_token": "tok",
          "confluence.base_url": "/",
        }),
        "confluence",
      ),
    };
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("should not be called", { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Basic happy path: page indexed, cursor advances (existing test — kept)
  // -------------------------------------------------------------------------
  test("indexes pages from Confluence CQL search and advances cursor", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      expect(u).toContain("example.atlassian.net/wiki/rest/api/content/search");
      expect(u).toContain("cql=");
      return new Response(
        JSON.stringify({
          results: [
            {
              type: "page",
              id: "12345",
              title: "Wiki Page",
              history: {
                lastUpdated: {
                  when: "2026-04-01T12:00:00.000+0000",
                  by: {
                    accountId: "atlassian-acct-1",
                    displayName: "Wiki Author",
                    email: "wiki.author@example.com",
                  },
                },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const ctx = {
      vault: createStubVault({
        "confluence.email": "u@example.com",
        "confluence.api_token": "tok",
        "confluence.base_url": "https://example.atlassian.net",
      }),
      db,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        db,
        createStubVault({
          "confluence.email": "u@example.com",
          "confluence.api_token": "tok",
          "confluence.base_url": "https://example.atlassian.net",
        }),
        "confluence",
      ),
    };
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-cfl1:");
    expectServiceItemCount(db, "confluence", 1);
    const row = db
      .prepare("SELECT author_id FROM item WHERE service = 'confluence' LIMIT 1")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // wikiApiBase: base url already ends with /wiki (line 26 branch)
  // -------------------------------------------------------------------------
  test("handles base_url that already ends with /wiki", async () => {
    const ctxDb = createMemoryIndexDb();
    const ctx = {
      db: ctxDb,
      vault: createStubVault({
        "confluence.email": "u@example.com",
        "confluence.api_token": "tok",
        "confluence.base_url": "https://example.atlassian.net/wiki",
      }),
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        ctxDb,
        createStubVault({
          "confluence.email": "u@example.com",
          "confluence.api_token": "tok",
          "confluence.base_url": "https://example.atlassian.net/wiki",
        }),
        "confluence",
      ),
    };
    // We just need to capture the URL that was fetched; return a valid empty page
    let fetchedUrl = "";
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      fetchedUrl = urlFromFetchInput(input);
      return Promise.resolve(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    }) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    await sync.sync(ctx, null);
    // Must NOT double up /wiki/wiki
    expect(fetchedUrl).toContain("example.atlassian.net/wiki/rest/api/content/search");
    expect(fetchedUrl).not.toContain("/wiki/wiki");
  });

  // -------------------------------------------------------------------------
  // Failure responses: rate-limit (lines 181-183), non-OK (185-186), unparseable body (193)
  // -------------------------------------------------------------------------
  test.each([
    ["429 rate-limit response", 429, "rate limited", "rate limited"],
    ["non-ok HTTP response", 500, "internal server error", "Confluence sync HTTP 500"],
    ["invalid JSON body", 200, "not json {{{{", "invalid JSON"],
  ])("throws on %s", async (_label, status, body, expectedMessage) => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(status, body) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    await expect(sync.sync(ctx, null)).rejects.toThrow(expectedMessage);
  });

  // -------------------------------------------------------------------------
  // Missing results array (line 197-198)
  // -------------------------------------------------------------------------
  test("throws when results field is absent from response", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(200, JSON.stringify({ notResults: [] })) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    await expect(sync.sync(ctx, null)).rejects.toThrow("missing results");
  });

  // -------------------------------------------------------------------------
  // No-op: individual credential absent (lines 265-272): only token missing
  // -------------------------------------------------------------------------
  test("no-op when api_token is empty string", async () => {
    const ctxDb = createMemoryIndexDb();
    const ctx = {
      db: ctxDb,
      vault: createStubVault({
        "confluence.email": "u@example.com",
        "confluence.api_token": "",
        "confluence.base_url": "https://example.atlassian.net",
      }),
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        ctxDb,
        createStubVault({
          "confluence.email": "u@example.com",
          "confluence.api_token": "",
          "confluence.base_url": "https://example.atlassian.net",
        }),
        "confluence",
      ),
    };
    globalThis.fetch = (() =>
      Promise.resolve(new Response("nope", { status: 200 }))) as unknown as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toBeNull();
  });
});
