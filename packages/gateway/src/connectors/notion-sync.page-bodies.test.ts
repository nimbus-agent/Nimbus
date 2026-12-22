import { expect, test } from "bun:test";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  silentSyncContextExtras,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { NOTION_BODY_FETCH_BUDGET_PER_SYNC } from "./notion-page-body.ts";
import { createNotionSyncable } from "./notion-sync.ts";
import { encodeWatermarkCursorV1 } from "./sync-watermark-cursor-v1.ts";
import {
  installSearchAndBlocks,
  makeOauthPayload,
  makePage,
} from "./testing/notion-sync.test-helpers.ts";

describeWithFetchRestore("notion-sync", () => {
  // ── Task 5: full-body walk integration ──────────────────────────────────

  test("indexes a page body from its blocks", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    installSearchAndBlocks([makePage("pg-1")], {
      "pg-1": [
        {
          id: "b1",
          type: "paragraph",
          has_children: false,
          paragraph: { rich_text: [{ plain_text: "decided to ship" }] },
        },
      ],
    });
    await createNotionSyncable({ ensureNotionMcpRunning: async () => {} }).sync(
      syncTestContext(db, vault, "notion"),
      null,
    );
    const row = db
      .query<{ body: string; body_complete: number; meta: string }, []>(
        "SELECT body, body_complete, metadata AS meta FROM item WHERE service = 'notion'",
      )
      .get();
    expect(row?.body).toBe("decided to ship");
    expect(row?.body_complete).toBe(1);
    expect(JSON.parse(row?.meta ?? "{}").bodyFetch).toBe("complete");
    db.close();
  });

  test("skips a page whose bodyFetch is recorded and modified_at is unchanged", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const page = makePage("pg-1");
    const first = installSearchAndBlocks([page], { "pg-1": [] });
    const syncable = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    await syncable.sync(syncTestContext(db, vault, "notion"), null);
    expect(first.count()).toBe(1);
    // Second pass with the watermark cleared: same page, unchanged.
    const second = installSearchAndBlocks([page], { "pg-1": [] });
    await syncable.sync(syncTestContext(db, vault, "notion"), null);
    expect(second.count()).toBe(0);
    db.close();
  });

  test("re-fetches a page a metadata_only reindex stripped, though its verdict is still recorded", async () => {
    // `reindexConnector` NULLs `body` but leaves `metadata.bodyFetch`; skipping on the verdict
    // alone would leave the page bodyless for good once the owner deepens Notion again.
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const page = makePage("pg-1");
    installSearchAndBlocks([page], { "pg-1": [] });
    const syncable = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    await syncable.sync(syncTestContext(db, vault, "notion"), null);
    db.run(
      "UPDATE item SET body = NULL, body_preview = NULL, body_complete = 0 WHERE service = 'notion'",
    );

    const second = installSearchAndBlocks([page], { "pg-1": [] });
    await syncable.sync(syncTestContext(db, vault, "notion"), null);
    expect(second.count()).toBe(1);
    db.close();
  });

  test("a page first synced at metadata_only is fetched again once Notion is deepened to full", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const page = makePage("pg-1");
    installSearchAndBlocks([page], { "pg-1": [] });
    const syncable = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    await syncable.sync(syncTestContext(db, vault, "notion", "metadata_only"), null);

    const second = installSearchAndBlocks([page], { "pg-1": [] });
    await syncable.sync(syncTestContext(db, vault, "notion", "full"), null);
    expect(second.count()).toBe(1);
    db.close();
  });

  test("a capped page is skipped on the next pass — no perpetual re-fetch", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const page = makePage("pg-1");
    // Nesting one level past MAX_DEPTH (3) forces outcome "capped".
    const deep = {
      "pg-1": [
        {
          id: "b1",
          type: "bulleted_list_item",
          has_children: true,
          bulleted_list_item: { rich_text: [{ plain_text: "L1" }] },
        },
      ],
      b1: [
        {
          id: "b2",
          type: "bulleted_list_item",
          has_children: true,
          bulleted_list_item: { rich_text: [{ plain_text: "L2" }] },
        },
      ],
      b2: [
        {
          id: "b3",
          type: "bulleted_list_item",
          has_children: true,
          bulleted_list_item: { rich_text: [{ plain_text: "L3" }] },
        },
      ],
      b3: [
        {
          id: "b4",
          type: "bulleted_list_item",
          has_children: false,
          bulleted_list_item: { rich_text: [{ plain_text: "L4" }] },
        },
      ],
    };
    const syncable = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    installSearchAndBlocks([page], deep);
    await syncable.sync(syncTestContext(db, vault, "notion"), null);
    const row = db
      .query<{ body_complete: number; meta: string }, []>(
        "SELECT body_complete, metadata AS meta FROM item WHERE service = 'notion'",
      )
      .get();
    expect(row?.body_complete).toBe(0);
    expect(JSON.parse(row?.meta ?? "{}").bodyFetch).toBe("capped");
    const second = installSearchAndBlocks([page], deep);
    await syncable.sync(syncTestContext(db, vault, "notion"), null);
    expect(second.count()).toBe(0); // the regression this whole design exists to prevent
    db.close();
  });

  test("an errored page indexes title-only with no bodyFetch key, and the sync still succeeds", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const page = makePage("pg-1");
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v1/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [page], has_more: false, next_cursor: null }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(new Response("{}", { status: 500 }));
    }) as unknown as typeof fetch;
    // A block-fetch failure must not reject the whole sync — the page still
    // indexes with what we already know about it (title, URL), just no body.
    const r = await createNotionSyncable({ ensureNotionMcpRunning: async () => {} }).sync(
      syncTestContext(db, vault, "notion"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .query<{ title: string; meta: string; body_complete: number }, []>(
        "SELECT title, metadata AS meta, body_complete FROM item WHERE service = 'notion'",
      )
      .get();
    expect(row?.title).toBe("Hello"); // title-only: the title still indexed despite the body error
    // Absence of `bodyFetch` is the retry signal, but a later pass only
    // re-examines this page if it is edited again (new last_edited_time) or
    // `nimbus index rebody` clears the watermark — see notion-sync.ts.
    expect(JSON.parse(row?.meta ?? "{}").bodyFetch).toBeUndefined();
    expect(row?.body_complete).toBe(0);
    db.close();
  });

  test("the watermark is pinned when the budget stops the pass", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    // More pages than the budget can serve: BUDGET / PER_PAGE_MAX pages fit.
    const many = Array.from({ length: NOTION_BODY_FETCH_BUDGET_PER_SYNC + 5 }, (_, i) =>
      makePage(`pg-${String(i)}`),
    );
    installSearchAndBlocks(many, {});
    // Real Notion quota (burst 5) would force this test to wait on real
    // wall-clock refills once the walk issues more than a handful of
    // requests — same override pattern as notion-page-body.test.ts's `deps()`
    // and zoom-sync.test.ts's `fastLimiter`.
    const fastLimiter = new ProviderRateLimiter({
      notion: { requestsPerMinute: 600_000, burstSize: 1000 },
    });
    const ctx = {
      db,
      vault,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(db, vault, "notion"),
      rateLimiter: fastLimiter,
    };
    const r = await createNotionSyncable({ ensureNotionMcpRunning: async () => {} }).sync(
      ctx,
      null,
    );
    expect(r.cursor).toBe(encodeWatermarkCursorV1("nimbus-ntn1:", { v: 1, watermark: null }));
    db.close();
  });

  test("the watermark advances when the budget does not stop the pass", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    installSearchAndBlocks([makePage("pg-1")], { "pg-1": [] });
    const r = await createNotionSyncable({ ensureNotionMcpRunning: async () => {} }).sync(
      syncTestContext(db, vault, "notion"),
      null,
    );
    // The cursor is a base64url-encoded JSON payload (nimbus-json-cursor.ts),
    // not a literal string, so compare it against the real encoder rather
    // than substring-matching the raw ISO timestamp.
    expect(r.cursor).toBe(
      encodeWatermarkCursorV1("nimbus-ntn1:", { v: 1, watermark: "2026-04-01T12:00:00.000Z" }),
    );
    db.close();
  });
});
