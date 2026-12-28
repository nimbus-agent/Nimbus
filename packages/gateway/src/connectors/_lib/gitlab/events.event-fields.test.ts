import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { syncGitlabEventsPages } from "./events.ts";
import {
  describeGitlabEvents,
  makeEventsResponse,
  makeIssueEvent,
  makeMrEvent,
} from "./testing/events.test-helpers.ts";

// ---------------------------------------------------------------------------
// upsertFromMergeRequestEvent — author branches
// ---------------------------------------------------------------------------

describeGitlabEvents("MR event — author_username absent → null authorId", () => {
  test("MR without author_username resolves to null authorId", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ author_username: undefined, author: undefined });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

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
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).toBeNull();
  });
});

describeGitlabEvents("MR event — empty author_username → null authorId", () => {
  test("MR with empty-string author_username resolves to null authorId", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeMrEvent({ author_username: "" });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT author_id FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).toBeNull();
  });
});

describeGitlabEvents(
  "MR event — author_name undefined → falls back to username for displayName",
  () => {
    test("MR with author_username but no author_name uses username as displayName", async () => {
      const db = createMemoryIndexDb();
      const ctx = syncTestContext(db, createStubVault({}), "gitlab");
      const now = Date.now();

      const event = makeMrEvent({ author_username: "charlie", author: undefined });
      globalThis.fetch = (() =>
        Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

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
      const row = db.prepare("SELECT author_id FROM item WHERE service = 'gitlab' LIMIT 1").get() as
        | { author_id: string | null }
        | undefined;
      // author_id should be resolved (not null) because username is present
      expect(row?.author_id).not.toBeNull();
    });
  },
);

// ---------------------------------------------------------------------------
// upsertFromMergeRequestEvent — title truncation
// ---------------------------------------------------------------------------

describeGitlabEvents("MR event — title longer than 512 chars is truncated", () => {
  test("title > 512 characters is truncated to 512", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const longTitle = "A".repeat(600);
    const event = makeMrEvent({ target_title: longTitle });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT title FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { title: string }
      | undefined;
    expect(row?.title).toHaveLength(512);
  });
});

// ---------------------------------------------------------------------------
// upsertFromMergeRequestEvent — modifiedAt fallback
// ---------------------------------------------------------------------------

describeGitlabEvents("MR event — invalid created_at falls back to now", () => {
  test("MR with unparseable created_at uses current time as modifiedAt", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const t0 = Date.now();

    const event = makeMrEvent({ created_at: "not-a-date" });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(t0 - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT modified_at FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { modified_at: number }
      | undefined;
    // modified_at should be roughly "now", not a parsed date
    expect(row?.modified_at).toBeGreaterThanOrEqual(t0 - 1000);
  });
});

// ---------------------------------------------------------------------------
// upsertFromIssueEvent — title truncation + author branches
// ---------------------------------------------------------------------------

describeGitlabEvents("Issue event — title longer than 512 chars is truncated", () => {
  test("Issue title > 512 chars is truncated to 512", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const longTitle = "B".repeat(700);
    const event = makeIssueEvent({ target_title: longTitle });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT title FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { title: string }
      | undefined;
    expect(row?.title).toHaveLength(512);
  });
});

describeGitlabEvents("Issue event — author_username absent → null authorId", () => {
  test("Issue without author_username resolves to null authorId", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const event = makeIssueEvent({ author_username: undefined });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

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
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).toBeNull();
  });
});

describeGitlabEvents("Issue event — invalid created_at falls back to now", () => {
  test("Issue with unparseable created_at uses current time as modifiedAt", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const t0 = Date.now();

    const event = makeIssueEvent({ created_at: "bad-date" });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(t0 - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT modified_at FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { modified_at: number }
      | undefined;
    expect(row?.modified_at).toBeGreaterThanOrEqual(t0 - 1000);
  });
});

// ---------------------------------------------------------------------------
// processEvent — optional fields absent (title, action_name, created_at)
// ---------------------------------------------------------------------------

describeGitlabEvents("processEvent — target_title absent → falls back to '(no title)'", () => {
  test("MR event without target_title gets title '(no title)'", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const { target_title: _removed, ...rest } = makeMrEvent();
    const event = { ...rest };
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(now - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT title FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { title: string }
      | undefined;
    expect(row?.title).toBe("(no title)");
  });
});

describeGitlabEvents("processEvent — created_at absent → uses generated ISO string", () => {
  test("MR event without created_at uses now-based ISO for modified_at", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const t0 = Date.now();

    const { created_at: _removed, ...rest } = makeMrEvent();
    const event = { ...rest };
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(t0 - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db.prepare("SELECT modified_at FROM item WHERE service = 'gitlab' LIMIT 1").get() as
      | { modified_at: number }
      | undefined;
    // modified_at should be within a few seconds of now
    expect(row?.modified_at).toBeGreaterThanOrEqual(t0 - 5000);
  });

  test("an accepted event without created_at is merged but records NO merged_at (never the sync time)", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const t0 = Date.now();

    const { created_at: _removed, ...rest } = makeMrEvent({ action_name: "accepted" });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([{ ...rest }]))) as unknown as typeof fetch;

    await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: new Date(t0 - 86400_000).toISOString() },
      1,
      performance.now(),
    );

    const row = db
      .prepare("SELECT modified_at, metadata FROM item WHERE service = 'gitlab' LIMIT 1")
      .get() as { modified_at: number; metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["state"]).toBe("merged");
    expect("merged_at" in meta).toBe(false);
    expect("opened_at_ms" in meta).toBe(false);
    // only the row's own modified_at falls back to the sync time
    expect(row?.modified_at).toBeGreaterThanOrEqual(t0 - 5000);
    db.close();
  });
});

describeGitlabEvents("gitlabApplyEventsPage — created_at advances newestIso", () => {
  test("newestIso advances when event created_at is newer than floor", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    const newerDate = new Date(now - 600_000).toISOString(); // 10 min ago
    const event = makeMrEvent({ created_at: newerDate });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const floorAfter = new Date(now - 86400_000).toISOString(); // 1 day ago
    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter },
      1,
      performance.now(),
    );

    // cursor should advance to the event's created_at
    expect(result.cursorAfter).toBe(newerDate);
    expect(result.hasMore).toBe(false);
  });
});

describeGitlabEvents("gitlabApplyEventsPage — older created_at does not update newestIso", () => {
  test("newestIso stays at floor when all events are older", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    // floor is recent; event is older than the floor
    const floor = new Date(now - 3600_000).toISOString(); // 1 hour ago
    const olderThanFloor = new Date(now - 7200_000).toISOString(); // 2 hours ago
    const event = makeIssueEvent({ created_at: olderThanFloor });
    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([event]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      { floorAfter: floor },
      1,
      performance.now(),
    );

    // cursorAfter stays at the floor since no event was newer
    expect(result.cursorAfter).toBe(floor);
  });
});
