import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { syncGitlabEventsPages } from "./events.ts";
import { makeEventsResponse, makeMrEvent } from "./testing/events.test-helpers.ts";

// ---------------------------------------------------------------------------
// gitlabFetchEventsPage — error paths
// ---------------------------------------------------------------------------

describeWithFetchRestore("gitlabFetchEventsPage — 429 throws and penalises", () => {
  test("429 response throws with message containing '429'", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("Rate limited", {
          status: 429,
          headers: { "retry-after": "30" },
        }),
      )) as unknown as typeof fetch;

    await expect(
      syncGitlabEventsPages(
        ctx,
        "token",
        "https://gitlab.com/api/v4",
        "https://gitlab.com",
        new Date(now - 86400_000).toISOString(),
        1,
        performance.now(),
      ),
    ).rejects.toThrow("429");
  });
});

describeWithFetchRestore(
  "gitlabFetchEventsPage — 429 with no retry-after header uses default 60s",
  () => {
    test("429 without retry-after header still throws", async () => {
      const db = createMemoryIndexDb();
      const ctx = syncTestContext(db, createStubVault({}), "gitlab");
      const now = Date.now();

      // No retry-after header → ra === null → sec defaults to 60
      globalThis.fetch = (() =>
        Promise.resolve(
          new Response("Too many requests", { status: 429 }),
        )) as unknown as typeof fetch;

      await expect(
        syncGitlabEventsPages(
          ctx,
          "token",
          "https://gitlab.com/api/v4",
          "https://gitlab.com",
          new Date(now - 86400_000).toISOString(),
          1,
          performance.now(),
        ),
      ).rejects.toThrow("429");
    });
  },
);

describeWithFetchRestore(
  "gitlabFetchEventsPage — 429 with non-numeric retry-after uses 60s",
  () => {
    test("429 with non-numeric retry-after still throws", async () => {
      const db = createMemoryIndexDb();
      const ctx = syncTestContext(db, createStubVault({}), "gitlab");
      const now = Date.now();

      // retry-after = "abc" → parseInt returns NaN → isFinite(NaN) false → 60_000
      globalThis.fetch = (() =>
        Promise.resolve(
          new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "abc" },
          }),
        )) as unknown as typeof fetch;

      await expect(
        syncGitlabEventsPages(
          ctx,
          "token",
          "https://gitlab.com/api/v4",
          "https://gitlab.com",
          new Date(now - 86400_000).toISOString(),
          1,
          performance.now(),
        ),
      ).rejects.toThrow("429");
    });
  },
);

describeWithFetchRestore("gitlabFetchEventsPage — non-ok (500) throws", () => {
  test("500 response throws with status in message", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("Internal Server Error", { status: 500 }),
      )) as unknown as typeof fetch;

    await expect(
      syncGitlabEventsPages(
        ctx,
        "token",
        "https://gitlab.com/api/v4",
        "https://gitlab.com",
        new Date(now - 86400_000).toISOString(),
        1,
        performance.now(),
      ),
    ).rejects.toThrow("500");
  });
});

describeWithFetchRestore("gitlabFetchEventsPage — invalid JSON throws", () => {
  test("non-JSON body throws 'GitLab events: invalid JSON'", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    globalThis.fetch = (() =>
      Promise.resolve(new Response("not json {{", { status: 200 }))) as unknown as typeof fetch;

    await expect(
      syncGitlabEventsPages(
        ctx,
        "token",
        "https://gitlab.com/api/v4",
        "https://gitlab.com",
        new Date(now - 86400_000).toISOString(),
        1,
        performance.now(),
      ),
    ).rejects.toThrow("invalid JSON");
  });
});

describeWithFetchRestore("gitlabFetchEventsPage — non-array JSON throws", () => {
  test("JSON object body throws 'GitLab events: expected array'", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ not: "an array" }), { status: 200 }),
      )) as unknown as typeof fetch;

    await expect(
      syncGitlabEventsPages(
        ctx,
        "token",
        "https://gitlab.com/api/v4",
        "https://gitlab.com",
        new Date(now - 86400_000).toISOString(),
        1,
        performance.now(),
      ),
    ).rejects.toThrow("expected array");
  });
});

// ---------------------------------------------------------------------------
// gitlabShouldContinuePaging — branches
// ---------------------------------------------------------------------------

describeWithFetchRestore("gitlabShouldContinuePaging — no x-next-page header stops paging", () => {
  test("response without x-next-page header → hasMore false, single page", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    globalThis.fetch = (() =>
      Promise.resolve(makeEventsResponse([makeMrEvent()]))) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.hasMore).toBe(false);
    expect(result.cursorPage).toBe(1);
  });
});

describeWithFetchRestore(
  "gitlabShouldContinuePaging — empty x-next-page header stops paging",
  () => {
    test("response with empty x-next-page header → hasMore false", async () => {
      const db = createMemoryIndexDb();
      const ctx = syncTestContext(db, createStubVault({}), "gitlab");
      const now = Date.now();

      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(JSON.stringify([makeMrEvent()]), {
            status: 200,
            headers: { "x-next-page": "" },
          }),
        )) as unknown as typeof fetch;

      const result = await syncGitlabEventsPages(
        ctx,
        "token",
        "https://gitlab.com/api/v4",
        "https://gitlab.com",
        new Date(now - 86400_000).toISOString(),
        1,
        performance.now(),
      );

      expect(result.hasMore).toBe(false);
    });
  },
);

describeWithFetchRestore(
  "gitlabShouldContinuePaging — x-next-page same as current page stops paging",
  () => {
    test("x-next-page equals current page number → hasMore false", async () => {
      const db = createMemoryIndexDb();
      const ctx = syncTestContext(db, createStubVault({}), "gitlab");
      const now = Date.now();

      // x-next-page = "1" (same as startPage=1) → nextPageRaw !== String(page) is false
      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(JSON.stringify([makeMrEvent()]), {
            status: 200,
            headers: { "x-next-page": "1" },
          }),
        )) as unknown as typeof fetch;

      const result = await syncGitlabEventsPages(
        ctx,
        "token",
        "https://gitlab.com/api/v4",
        "https://gitlab.com",
        new Date(now - 86400_000).toISOString(),
        1,
        performance.now(),
      );

      expect(result.hasMore).toBe(false);
    });
  },
);

describeWithFetchRestore("gitlabShouldContinuePaging — empty items array stops paging", () => {
  test("empty items array with x-next-page header → hasMore false", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    // itemCount = 0 → hasNext is false even with a valid x-next-page
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "x-next-page": "2" },
        }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.hasMore).toBe(false);
  });
});

describeWithFetchRestore(
  "gitlabShouldContinuePaging — non-numeric x-next-page stops paging",
  () => {
    test("x-next-page 'abc' → parseInt returns NaN → stops paging", async () => {
      const db = createMemoryIndexDb();
      const ctx = syncTestContext(db, createStubVault({}), "gitlab");
      const now = Date.now();

      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(JSON.stringify([makeMrEvent()]), {
            status: 200,
            headers: { "x-next-page": "abc" },
          }),
        )) as unknown as typeof fetch;

      const result = await syncGitlabEventsPages(
        ctx,
        "token",
        "https://gitlab.com/api/v4",
        "https://gitlab.com",
        new Date(now - 86400_000).toISOString(),
        1,
        performance.now(),
      );

      expect(result.hasMore).toBe(false);
    });
  },
);

describeWithFetchRestore("gitlabShouldContinuePaging — x-next-page zero stops paging", () => {
  test("x-next-page = '0' (np <= 0) → stops paging", async () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "gitlab");
    const now = Date.now();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify([makeMrEvent()]), {
          status: 200,
          headers: { "x-next-page": "0" },
        }),
      )) as unknown as typeof fetch;

    const result = await syncGitlabEventsPages(
      ctx,
      "token",
      "https://gitlab.com/api/v4",
      "https://gitlab.com",
      new Date(now - 86400_000).toISOString(),
      1,
      performance.now(),
    );

    expect(result.hasMore).toBe(false);
  });
});
