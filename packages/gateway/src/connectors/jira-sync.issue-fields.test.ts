import { expect, test } from "bun:test";
import { describeWithFetchRestore, expectServiceItemCount } from "./connector-sync-test-helpers.ts";
import { createJiraSyncable } from "./jira-sync.ts";
import { credCtx, makeIssue, singlePageFetch } from "./testing/jira-sync.test-helpers.ts";

describeWithFetchRestore("jira-sync", () => {
  // ── issue field edge cases ─────────────────────────────────────────────────

  test("skips issue with no key field", async () => {
    const { db, ctx } = credCtx();
    // Issue missing 'key' → jiraIndexOneIssue returns false → not counted
    const noKeyIssue = { id: "10099", fields: { summary: "No key" } };
    globalThis.fetch = singlePageFetch([noKeyIssue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "jira", 0);
  });

  test("skips non-object entries in the issues array", async () => {
    const { db, ctx } = credCtx();
    globalThis.fetch = (async (): Promise<Response> => {
      // One entry is a primitive string (not a record), one is valid
      return new Response(
        JSON.stringify({
          issues: ["not-an-object", makeIssue({ key: "NIM-2" })],
          isLast: true,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    // "not-an-object" → asRecord returns undefined → continue; NIM-2 is indexed
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "jira", 1);
  });

  test("handles issue with null description", async () => {
    const { db, ctx } = credCtx();
    globalThis.fetch = singlePageFetch([makeIssue({ description: null })]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT body_preview FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { body_preview: string }
      | undefined;
    expect(row?.body_preview).toBe("");
  });

  test("handles issue with undefined description (missing field)", async () => {
    const { db, ctx } = credCtx();
    // Fields without description key at all
    const issue = {
      id: "10001",
      key: "NIM-1",
      fields: { summary: "Test", updated: "2026-04-01T12:00:00.000+0000" },
    };
    globalThis.fetch = singlePageFetch([issue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT body_preview FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { body_preview: string }
      | undefined;
    expect(row?.body_preview).toBe("");
  });

  test("handles issue with string description", async () => {
    const { db, ctx } = credCtx();
    globalThis.fetch = singlePageFetch([makeIssue({ description: "plain text description" })]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT body_preview FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { body_preview: string }
      | undefined;
    expect(row?.body_preview).toBe("plain text description");
  });

  test("handles issue with ADF object description (serialized to JSON)", async () => {
    const { db, ctx } = credCtx();
    const adf = {
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
    };
    globalThis.fetch = singlePageFetch([makeIssue({ description: adf })]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT body_preview FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { body_preview: string }
      | undefined;
    expect(row?.body_preview).toContain("doc");
  });

  test("truncates description longer than 512 chars", async () => {
    const { db, ctx } = credCtx();
    const longDesc = "x".repeat(600);
    globalThis.fetch = singlePageFetch([makeIssue({ description: longDesc })]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT body_preview FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { body_preview: string }
      | undefined;
    expect(row?.body_preview?.length).toBeLessThanOrEqual(512);
  });

  test("truncates title/summary longer than 512 chars", async () => {
    const { db, ctx } = credCtx();
    const longSummary = "y".repeat(600);
    globalThis.fetch = singlePageFetch([makeIssue({ summary: longSummary })]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { title: string }
      | undefined;
    expect(row?.title?.length).toBeLessThanOrEqual(512);
  });

  // ── creator/author resolution edge cases ──────────────────────────────────

  test("handles issue with no creator field", async () => {
    const { db, ctx } = credCtx();
    const issue = {
      id: "10001",
      key: "NIM-1",
      fields: {
        summary: "No creator",
        updated: "2026-04-01T12:00:00.000+0000",
        creator: undefined,
      },
    };
    globalThis.fetch = singlePageFetch([issue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    // No creator → authorId should be null
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).toBeNull();
  });

  test("handles creator with no emailAddress (uses accountId only path)", async () => {
    const { db, ctx } = credCtx();
    const issue = makeIssue({
      creator: { accountId: "acct-no-email", displayName: "No Email Author" },
    });
    globalThis.fetch = singlePageFetch([issue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    // resolvePersonForSync with accountId only → not null
    expect(row?.author_id).not.toBeNull();
  });

  test("handles creator with empty accountId (author resolves to null)", async () => {
    const { db, ctx } = credCtx();
    const issue = makeIssue({
      creator: { accountId: "", displayName: "Empty AccountId" },
    });
    globalThis.fetch = singlePageFetch([issue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    // empty accountId → resolveJiraIssueAuthorId returns null
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).toBeNull();
  });

  // ── issue with no fields object ───────────────────────────────────────────

  test("handles issue with no fields object (uses key as summary)", async () => {
    const { db, ctx } = credCtx();
    // No 'fields' property at all
    const issue = { id: "10001", key: "NIM-5" };
    globalThis.fetch = singlePageFetch([issue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = db.prepare("SELECT title FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { title: string }
      | undefined;
    // No fields → key used as summary
    expect(row?.title).toBe("NIM-5");
  });

  test("handles issue with no updated field (uses syncTime)", async () => {
    const { ctx } = credCtx();
    const issue = { id: "10001", key: "NIM-6", fields: { summary: "No updated" } };
    globalThis.fetch = singlePageFetch([issue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
  });
});
