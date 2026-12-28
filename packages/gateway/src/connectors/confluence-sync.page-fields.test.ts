import { expect, test } from "bun:test";
import { createConfluenceSyncable } from "./confluence-sync.ts";
import { describeWithFetchRestore, expectServiceItemCount } from "./connector-sync-test-helpers.ts";
import { makeCtx, makeFetch, makePageResult } from "./testing/confluence-sync.test-helpers.ts";

describeWithFetchRestore("confluence-sync", () => {
  // -------------------------------------------------------------------------
  // Non-record item in results (lines 115-116)
  // -------------------------------------------------------------------------
  test("skips non-record items in results", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({ results: [null, 42, "string-item", makePageResult()] }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    // Only the valid page should be indexed; the three non-records are skipped
    expect(r.itemsUpserted).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Non-page type item (lines 118-119)
  // -------------------------------------------------------------------------
  test("skips non-page type items (e.g. blogpost)", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({ results: [{ type: "blogpost", id: "99", title: "Blog" }] }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(ctx.db, "confluence", 0);
  });

  // -------------------------------------------------------------------------
  // Missing id field (lines 122-123)
  // -------------------------------------------------------------------------
  test("skips page with missing id field", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({ results: [{ type: "page", title: "No ID Page" }] }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Title fallback to id when title field absent (line 125)
  // -------------------------------------------------------------------------
  test("falls back to id as title when title field is absent", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          {
            type: "page",
            id: "9999",
            // no title field
            history: {
              lastUpdated: { when: "2026-04-01T10:00:00.000+0000", by: { accountId: "acc-2" } },
            },
          },
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = ctx.db
      .prepare("SELECT title FROM item WHERE service = 'confluence' AND external_id = '9999'")
      .get() as { title: string } | undefined;
    expect(row?.title).toBe("9999");
  });

  // -------------------------------------------------------------------------
  // Title truncated to 512 chars (line 140)
  // -------------------------------------------------------------------------
  test("truncates title longer than 512 characters", async () => {
    const ctx = makeCtx();
    const longTitle = "A".repeat(600);
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({ results: [makePageResult({ title: longTitle })] }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = ctx.db
      .prepare("SELECT title FROM item WHERE service = 'confluence' LIMIT 1")
      .get() as { title: string } | undefined;
    expect(row?.title ?? "").toHaveLength(512);
  });

  // -------------------------------------------------------------------------
  // lastModifiedFromContent: hist field absent (lines 40-41)
  // -------------------------------------------------------------------------
  test("indexes page with missing history field (no lastModified)", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [{ type: "page", id: "111", title: "No History" }],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    // No watermark so cursor watermark stays null → re-encode with null
    expect(r.cursor).toContain("nimbus-cfl1:");
  });

  // -------------------------------------------------------------------------
  // lastModifiedFromContent: hist present but lastUpdated absent (lines 44-45)
  // -------------------------------------------------------------------------
  test("indexes page where history exists but lastUpdated is missing", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [{ type: "page", id: "222", title: "Partial History", history: {} }],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
  });

  // -------------------------------------------------------------------------
  // confluenceLastUpdatedBy: author without email — resolves by accountId only
  // (lines 52-54 / resolveConfluenceAuthorId fallback path lines 83-86)
  // -------------------------------------------------------------------------
  test("resolves author when email is absent (display-name only path)", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          makePageResult({
            history: {
              lastUpdated: {
                when: "2026-04-02T10:00:00.000+0000",
                by: {
                  accountId: "acc-no-email",
                  displayName: "No Email Author",
                  // email intentionally absent
                },
              },
            },
          }),
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = ctx.db
      .prepare("SELECT author_id FROM item WHERE service = 'confluence' LIMIT 1")
      .get() as { author_id: string | null } | undefined;
    // resolvePersonForSync returns a person id
    expect(row?.author_id).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // resolveConfluenceAuthorId: accountId empty/absent → returns null (lines 71-72)
  // -------------------------------------------------------------------------
  test("sets null authorId when by.accountId is empty", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          makePageResult({
            history: {
              lastUpdated: {
                when: "2026-04-02T10:00:00.000+0000",
                by: { accountId: "", displayName: "Ghost" },
              },
            },
          }),
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = ctx.db
      .prepare("SELECT author_id FROM item WHERE service = 'confluence' LIMIT 1")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).toBeNull();
  });

  // -------------------------------------------------------------------------
  // resolveConfluenceAuthorId: email present but no @ sign → fallback path
  // (line 76 false branch)
  // -------------------------------------------------------------------------
  test("uses displayName-only path when email has no @ character", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          makePageResult({
            history: {
              lastUpdated: {
                when: "2026-04-02T10:00:00.000+0000",
                by: {
                  accountId: "acc-bad-email",
                  displayName: "Bad Email",
                  email: "not-an-email",
                },
              },
            },
          }),
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
  });

  // -------------------------------------------------------------------------
  // confluenceLastUpdatedBy: by field absent → authorId null (lines 53-54, 135)
  // -------------------------------------------------------------------------
  test("sets null authorId when lastUpdated.by is absent", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          {
            type: "page",
            id: "333",
            title: "No By Field",
            history: { lastUpdated: { when: "2026-04-02T10:00:00.000+0000" } },
          },
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = ctx.db
      .prepare("SELECT author_id FROM item WHERE service = 'confluence' LIMIT 1")
      .get() as { author_id: string | null } | undefined;
    expect(row?.author_id).toBeNull();
  });
});
