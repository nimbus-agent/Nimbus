import { expect, test } from "bun:test";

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
import { createJiraSyncable } from "./jira-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import {
  credCtx,
  credVault,
  makeIssue,
  singlePageFetch,
} from "./testing/jira-sync.test-helpers.ts";

/**
 * A cursor whose snapshot was attempted just now, so a sync makes ONLY the incremental request(s):
 * the paging tests below count requests and must not see the "my open work" snapshot's.
 */
function snapshotFreshCursor(): string {
  return encodeNimbusJsonCursor("nimbus-jra1:", {
    v: 1,
    floorJql: null,
    snapAt: Date.now(),
    ocAt: Date.now(),
    alAt: Date.now(),
  });
}

describeWithFetchRestore("jira-sync", () => {
  testConnectorSyncNoop(
    "no-op when credentials missing",
    () => createJiraSyncable({ ensureJiraMcpRunning: async () => {} }),
    EMPTY_NIMBUS_VAULT,
  );

  // ── no-op when only some credentials are provided ──────────────────────────

  // Any one blank credential is enough to make the whole sync a no-op. `"///"` is included here
  // because a base_url of only slashes normalizes to "".
  test.each([
    ["email is empty", "jira.email", ""],
    ["api_token is empty", "jira.api_token", ""],
    ["base_url normalizes to empty", "jira.base_url", "///"],
  ])("no-op when %s", async (_label, key, value) => {
    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const db = createMemoryIndexDb();
    const ctx = {
      db,
      vault: credVault({ [key]: value }),
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(db, credVault({ [key]: value }), "jira"),
    };
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toBeNull();
  });

  // ── main happy-path with creator+email ─────────────────────────────────────

  test("indexes issues from Jira search response and advances cursor", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      expect(u).toContain("example.atlassian.net/rest/api/3/search/jql");
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      expect(body.jql).toContain("updated");
      expect(body.fields).toContain("creator");
      return new Response(
        JSON.stringify({
          issues: [
            {
              id: "10001",
              key: "NIM-1",
              fields: {
                summary: "Ship Jira",
                description: { type: "doc", version: 1, content: [] },
                updated: "2026-04-01T12:00:00.000+0000",
                creator: {
                  accountId: "acct-1",
                  displayName: "Jira Author",
                  emailAddress: "jira.author@example.com",
                },
              },
            },
          ],
          isLast: true,
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const ctx = {
      vault: createStubVault({
        "jira.email": "u@example.com",
        "jira.api_token": "tok",
        "jira.base_url": "https://example.atlassian.net",
      }),
      db,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        db,
        createStubVault({
          "jira.email": "u@example.com",
          "jira.api_token": "tok",
          "jira.base_url": "https://example.atlassian.net",
        }),
        "jira",
      ),
    };
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-jra1:");
    expectServiceItemCount(db, "jira", 1);
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'jira' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).not.toBeNull();
  });

  // ── cursor decode branches ──────────────────────────────────────────────────

  test("null cursor produces initial JQL with date range", async () => {
    const { ctx } = credCtx();
    let capturedJql = "";
    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      capturedJql ||= typeof body.jql === "string" ? body.jql : ""; // the incremental request is the first
      return new Response(JSON.stringify({ issues: [], isLast: true }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await sync.sync(ctx, null);
    expect(capturedJql).toContain("updated >= -30d");
    expect(capturedJql).toContain("ORDER BY updated ASC");
  });

  test("empty string cursor is treated as null (initial JQL)", async () => {
    const { ctx } = credCtx();
    let capturedJql = "";
    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      capturedJql ||= typeof body.jql === "string" ? body.jql : ""; // the incremental request is the first
      return new Response(JSON.stringify({ issues: [], isLast: true }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await sync.sync(ctx, "");
    // empty string → decodeCursor returns null → jiraJqlFromCursor uses initial range
    expect(capturedJql).toContain("updated >= -30d");
  });

  // Every way a stored cursor can be unusable, and the one thing they must all
  // do: fall back to the INITIAL date range rather than to an empty or partial
  // JQL. A cursor that silently degraded to "no floor" would re-scan nothing and
  // look like a healthy incremental sync, so the assertion is the same for all
  // of them and the cases differ only in how the cursor is malformed.
  test.each([
    [
      "wrong prefix",
      () =>
        `bad-prefix:${Buffer.from(
          JSON.stringify({ v: 1, floorJql: "2026/01/01 00:00" }),
          "utf8",
        ).toString("base64url")}`,
    ],
    [
      "valid prefix but non-object payload",
      () => encodeNimbusJsonCursor("nimbus-jra1:", ["array"]),
    ],
    [
      "wrong v version",
      () => encodeNimbusJsonCursor("nimbus-jra1:", { v: 2, floorJql: "2026/01/01 00:00" }),
    ],
    [
      "non-string floorJql",
      () => encodeNimbusJsonCursor("nimbus-jra1:", { v: 1, floorJql: 12345 }),
    ],
    // null floorJql is VALID and decodes cleanly — it simply means "no floor
    // recorded yet", which lands on the same initial range.
    ["null floorJql", () => encodeNimbusJsonCursor("nimbus-jra1:", { v: 1, floorJql: null })],
  ])("cursor with %s falls back to the initial JQL range", async (_case, makeCursor) => {
    const { ctx } = credCtx();
    let capturedJql = "";
    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      capturedJql ||= typeof body.jql === "string" ? body.jql : ""; // the incremental request is the first
      return new Response(JSON.stringify({ issues: [], isLast: true }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await sync.sync(ctx, makeCursor());
    expect(capturedJql).toContain("updated >= -30d");
  });

  test("valid cursor with floorJql uses incremental JQL", async () => {
    const { ctx } = credCtx();
    let capturedJql = "";
    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      capturedJql ||= typeof body.jql === "string" ? body.jql : ""; // the incremental request is the first
      return new Response(JSON.stringify({ issues: [], isLast: true }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const cursor = encodeNimbusJsonCursor("nimbus-jra1:", { v: 1, floorJql: "2026/04/01 12:00" });
    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await sync.sync(ctx, cursor);
    expect(capturedJql).toContain('updated > "2026/04/01 12:00"');
    expect(capturedJql).toContain("ORDER BY updated ASC");
  });

  // ── HTTP error responses ───────────────────────────────────────────────────

  test("throws RateLimitError on HTTP 429", async () => {
    const { ctx } = credCtx();
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response("Rate limited", {
        status: 429,
        headers: { "retry-after": "30" },
      });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await expect(sync.sync(ctx, null)).rejects.toThrow("rate limited");
  });

  // 401/403 surface as UnauthenticatedError, other non-ok statuses as a generic error, and a
  // 200 with an unparseable body as a JSON error — in each case the message names the cause.
  test.each([
    ["UnauthenticatedError on HTTP 401", 401, "Unauthorized", "401"],
    ["UnauthenticatedError on HTTP 403", 403, "Forbidden", "403"],
    ["a generic error on non-ok HTTP status (500)", 500, "Server Error", "500"],
    ["an error on an invalid JSON response", 200, "not-json{{{", "invalid JSON"],
  ])("throws %s", async (_label, status, body, expectedMessage) => {
    const { ctx } = credCtx();
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(body, { status });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await expect(sync.sync(ctx, null)).rejects.toThrow(expectedMessage);
  });

  test("throws error when issues field is missing from response", async () => {
    const { ctx } = credCtx();
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(JSON.stringify({ total: 0 }), { status: 200 });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await expect(sync.sync(ctx, null)).rejects.toThrow("missing issues array");
  });

  test("throws error when response is not a JSON object", async () => {
    const { ctx } = credCtx();
    globalThis.fetch = (async (): Promise<Response> => {
      // asRecord returns undefined for non-objects → envelope?.issues is undefined
      return new Response(JSON.stringify([1, 2, 3]), { status: 200 });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    await expect(sync.sync(ctx, null)).rejects.toThrow("missing issues array");
  });

  // ── pagination ─────────────────────────────────────────────────────────────

  test("stops paging when issues array is empty", async () => {
    const { ctx } = credCtx();
    let callCount = 0;

    globalThis.fetch = (async (): Promise<Response> => {
      callCount += 1;
      return new Response(JSON.stringify({ issues: [], isLast: true }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, snapshotFreshCursor());
    expect(callCount).toBe(1);
    expect(r.itemsUpserted).toBe(0);
  });

  // ── cursor emission ────────────────────────────────────────────────────────

  test("cursor retains previous floorJql when no issues are returned", async () => {
    const { ctx } = credCtx();
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(JSON.stringify({ issues: [], isLast: true }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    // Provide a cursor with floorJql
    const prevCursor = encodeNimbusJsonCursor("nimbus-jra1:", {
      v: 1,
      floorJql: "2026/04/01 12:01",
    });
    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, prevCursor);
    // maxUpdatedIso is still "" → nextFloor = prev.floorJql
    expect(r.cursor).toContain("nimbus-jra1:");
    // Decode the cursor and verify floorJql preserved
    const decoded = JSON.parse(
      Buffer.from(r.cursor!.slice("nimbus-jra1:".length), "base64url").toString("utf8"),
    ) as { v: number; floorJql: string | null };
    expect(decoded.floorJql).toBe("2026/04/01 12:01");
  });

  test("cursor advances floorJql when issues are returned", async () => {
    const { ctx } = credCtx();
    globalThis.fetch = singlePageFetch([
      makeIssue({ key: "NIM-1", updated: "2026-05-10T08:00:00.000+0000" }),
    ]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.cursor).toContain("nimbus-jra1:");
    const decoded = JSON.parse(
      Buffer.from(r.cursor!.slice("nimbus-jra1:".length), "base64url").toString("utf8"),
    ) as { v: number; floorJql: string | null };
    // isoToJqlExclusiveFloor advances by 1 second
    expect(typeof decoded.floorJql).toBe("string");
    expect(decoded.floorJql).toContain("2026/05/10");
  });

  test("maxIso selects the later of two updated timestamps", async () => {
    const { ctx } = credCtx();
    // Two issues with different updated times → maxIso should pick the later one
    globalThis.fetch = singlePageFetch([
      makeIssue({ key: "NIM-1", updated: "2026-03-01T00:00:00.000+0000" }),
      makeIssue({ key: "NIM-2", id: "10002", updated: "2026-05-15T12:00:00.000+0000" }),
    ]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    const decoded = JSON.parse(
      Buffer.from(r.cursor!.slice("nimbus-jra1:".length), "base64url").toString("utf8"),
    ) as { v: number; floorJql: string | null };
    // Should contain the month of the later date
    expect(decoded.floorJql).toContain("2026/05/15");
  });

  test("isoToJqlExclusiveFloor returns fallback for invalid ISO", async () => {
    const { ctx } = credCtx();
    // Issue with invalid date → isoToJqlExclusiveFloor uses 1970 fallback
    const issue = {
      id: "10001",
      key: "NIM-1",
      fields: { summary: "Bad date", updated: "not-a-valid-date" },
    };
    globalThis.fetch = singlePageFetch([issue]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.cursor).toContain("nimbus-jra1:");
    const decoded = JSON.parse(
      Buffer.from(r.cursor!.slice("nimbus-jra1:".length), "base64url").toString("utf8"),
    ) as { v: number; floorJql: string | null };
    expect(decoded.floorJql).toBe("1970/01/01 00:00");
  });

  // ── bytes transferred ─────────────────────────────────────────────────────

  test("accumulates bytesTransferred across pages", async () => {
    const { ctx } = credCtx();
    globalThis.fetch = singlePageFetch([makeIssue()]);

    const sync = createJiraSyncable({ ensureJiraMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.bytesTransferred).toBeGreaterThan(0);
  });
});
