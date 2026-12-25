import { expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { syncGitlabEventsPages, webOriginFromApiBase } from "./events.ts";
import {
  describeGitlabEvents,
  makeEventsResponse,
  makeIssueEvent,
  makeMrEvent,
} from "./testing/events.test-helpers.ts";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("webOriginFromApiBase — strips /api/v4 suffix", () => {
  expect(webOriginFromApiBase("https://gitlab.example.com/api/v4")).toBe(
    "https://gitlab.example.com",
  );
});

test("webOriginFromApiBase — strips trailing slash then /api/v4", () => {
  // stripTrailingSlashes runs first, then the endsWith check
  expect(webOriginFromApiBase("https://gitlab.example.com/api/v4/")).toBe(
    "https://gitlab.example.com",
  );
});

test("webOriginFromApiBase — falls back to https://gitlab.com when no /api/v4", () => {
  expect(webOriginFromApiBase("https://gitlab.example.com/other")).toBe("https://gitlab.com");
});

test("webOriginFromApiBase — falls back to https://gitlab.com for arbitrary string", () => {
  expect(webOriginFromApiBase("https://gitlab.com")).toBe("https://gitlab.com");
});

// ---------------------------------------------------------------------------
// syncGitlabEventsPages — happy paths
// ---------------------------------------------------------------------------

describeGitlabEvents("syncGitlabEventsPages — MergeRequest event", () => {
  test("upserts a MergeRequest event into the DB", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({});
    const ctx = syncTestContext(db, vault, "gitlab");

    const event = makeMrEvent();
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const now = Date.now();
    const floorAfter = new Date(now - 86400_000).toISOString();
    const result = await syncGitlabEventsPages(
      ctx,
      "pat-token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(1);
    expect(result.hasMore).toBe(false);
    expectServiceItemCount(db, "gitlab", 1);
    const row = db
      .prepare("SELECT type, external_id FROM item WHERE service = 'gitlab' LIMIT 1")
      .get() as { type: string; external_id: string } | undefined;
    expect(row?.type).toBe("pr");
    expect(row?.external_id).toContain("!42");
  });
});

describeGitlabEvents("syncGitlabEventsPages — Issue event", () => {
  test("upserts an Issue event into the DB", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");

    const event = makeIssueEvent();
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const now = Date.now();
    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "gitlab", 1);
    const row = db
      .prepare("SELECT type, external_id FROM item WHERE service = 'gitlab' LIMIT 1")
      .get() as { type: string; external_id: string } | undefined;
    expect(row?.type).toBe("issue");
    expect(row?.external_id).toContain("#7");
    const meta = db
      .prepare("SELECT metadata FROM item WHERE service = 'gitlab' AND type = 'issue'")
      .get() as { metadata: string };
    const parsed = JSON.parse(meta.metadata) as Record<string, unknown>;
    expect(parsed["number"]).toBe(parsed["iid"]);
    expect(parsed["repo"]).toBe(parsed["project"]);
    expect(typeof parsed["repo"]).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// syncGitlabEventsPages — multi-page pagination
// ---------------------------------------------------------------------------

describeGitlabEvents("syncGitlabEventsPages — multi-page: follows x-next-page", () => {
  test("follows x-next-page through two pages then stops", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    let callCount = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify([makeMrEvent(), makeIssueEvent()]), {
          status: 200,
          headers: { "x-next-page": "2" },
        });
      }
      // Page 2: no next page header
      return new Response(JSON.stringify([makeMrEvent({ target_iid: 99 })]), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(callCount).toBe(2);
    expect(result.itemsUpserted).toBe(3);
    expect(result.hasMore).toBe(false);
    expectServiceItemCount(db, "gitlab", 3);
  });
});

describeGitlabEvents("syncGitlabEventsPages — MAX_PAGES_PER_SYNC cap → hasMore true", () => {
  test("stops with hasMore=true after MAX_PAGES_PER_SYNC (8) pages", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    let callCount = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      callCount += 1;
      // Always return a next page → forces MAX_PAGES_PER_SYNC cap
      const nextPage = callCount + 1;
      return new Response(JSON.stringify([makeMrEvent({ target_iid: callCount })]), {
        status: 200,
        headers: { "x-next-page": String(nextPage) },
      });
    }) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(callCount).toBe(8); // MAX_PAGES_PER_SYNC = 8
    expect(result.hasMore).toBe(true);
    expect(result.cursorPage).toBeGreaterThan(1);
    // cursorAfter is the original floorAfter when hasMore=true
    expect(result.cursorAfter).toBe(new Date(now - 86400_000).toISOString());
  });
});

describeGitlabEvents("syncGitlabEventsPages — bytesTransferred accumulates", () => {
  test("bytesTransferred reflects total text length across pages", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    // A commit event needs no project lookup, so the page is all that was read.
    const body = JSON.stringify([makeMrEvent({ target_type: "Commit" })]);
    globalThis.fetch = (() =>
      Promise.resolve(new Response(body, { status: 200 }))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.bytesTransferred).toBe(body.length);
  });
});

describeGitlabEvents("syncGitlabEventsPages — durationMs is non-negative", () => {
  test("durationMs is a non-negative number", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    globalThis.fetch = (() => Promise.resolve(makeEventsResponse([]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

// ---------------------------------------------------------------------------
// URL construction — webOrigin is used in URLs
// ---------------------------------------------------------------------------

describeGitlabEvents("upsertFromMergeRequestEvent — URL uses webOrigin", () => {
  test("MR item URL contains webOrigin and project path", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent();
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://mygitlab.example/api/v4",
      "https://mygitlab.example",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT url FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { url: string }
      | undefined;
    expect(row?.url).toContain("https://mygitlab.example");
    expect(row?.url).toContain("merge_requests/42");
  });
});

describeGitlabEvents("upsertFromIssueEvent — URL uses webOrigin", () => {
  test("Issue item URL contains webOrigin and issue path", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeIssueEvent();
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://mygitlab.example/api/v4",
      "https://mygitlab.example",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT url FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { url: string }
      | undefined;
    expect(row?.url).toContain("https://mygitlab.example");
    expect(row?.url).toContain("issues/7");
  });
});

describeGitlabEvents("syncGitlabEventsPages — unreadable stored metadata", () => {
  test.each([
    ["malformed JSON", "{not json"],
    ["JSON that is not an object", "[1, 2]"],
  ])("%s stored for the item is ignored, and the event still upserts", async (_label, stored) => {
    const db = createMemoryIndexDb();
    const base = syncTestContext(db, createStubVault({}), "gitlab");
    const ctx = { ...base, itemMetadata: () => stored };
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([makeMrEvent()]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "pat-token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(Date.now() - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    expect(result.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "gitlab", 1);
  });
});
