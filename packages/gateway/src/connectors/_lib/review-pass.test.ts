import { describe, expect, test } from "bun:test";
import { RateLimitError } from "../../sync/types.ts";
import {
  createReviewBudget,
  fetchPagesSameOrigin,
  REVIEW_PASS_LIMITS,
  reconcileChildren,
  reviewPassOrder,
  runReviewPassIsolated,
} from "./review-pass.ts";

function limiter(tokens: number) {
  const calls = { tryAcquire: 0, acquire: 0 };
  return {
    calls,
    tryAcquire: (_p: string) => {
      calls.tryAcquire++;
      if (tokens <= 0) return Promise.resolve(false);
      tokens--;
      return Promise.resolve(true);
    },
    acquire: () => {
      calls.acquire++;
      return Promise.resolve();
    },
  };
}
const asLimiter = (l: ReturnType<typeof limiter>) =>
  l as unknown as Parameters<typeof createReviewBudget>[1];

describe("review budget", () => {
  test("the budget stops at the first tryAcquire miss and never calls acquire", async () => {
    const l = limiter(2);
    const b = createReviewBudget("github", asLimiter(l));
    expect(await b.take()).toBe(true);
    expect(await b.take()).toBe(true);
    expect(await b.take()).toBe(false);
    expect(b.spent).toBe(2);
    expect(l.calls.acquire).toBe(0);
  });

  test("the budget stops at 60 requests", async () => {
    const l = limiter(1000);
    const b = createReviewBudget("github", asLimiter(l));
    for (let i = 0; i < REVIEW_PASS_LIMITS.requests; i++) expect(await b.take()).toBe(true);
    expect(await b.take()).toBe(false);
    expect(b.spent).toBe(60);
    expect(l.calls.tryAcquire).toBe(60);
  });
});

describe("fetchPagesSameOrigin", () => {
  const budget = () => createReviewBudget("github", asLimiter(limiter(1000)));

  test("follows next links and reports complete", async () => {
    const out = await fetchPagesSameOrigin(
      "https://api.x/a",
      (url) =>
        Promise.resolve(
          url.endsWith("/a") ? { items: [1], next: "https://api.x/b" } : { items: [2], next: null },
        ),
      budget(),
      5,
    );
    expect(out).toEqual({ items: [1, 2], complete: true });
  });

  test("paging stops at the page cap and reports incomplete", async () => {
    let n = 0;
    const out = await fetchPagesSameOrigin(
      "https://api.x/a",
      () => Promise.resolve({ items: [n++], next: "https://api.x/more" }),
      budget(),
      3,
    );
    expect(out.items).toEqual([0, 1, 2]);
    expect(out.complete).toBe(false);
  });

  test("a budget stop reports incomplete", async () => {
    const b = createReviewBudget("github", asLimiter(limiter(1)));
    const out = await fetchPagesSameOrigin(
      "https://api.x/a",
      () => Promise.resolve({ items: [1], next: "https://api.x/b" }),
      b,
      5,
    );
    expect(out).toEqual({ items: [1], complete: false });
  });

  test("an off-origin next link is not followed and reports incomplete", async () => {
    const seen: string[] = [];
    const out = await fetchPagesSameOrigin(
      "https://api.x/a",
      (url) => {
        seen.push(url);
        return Promise.resolve({ items: [1], next: "https://evil.example/b" });
      },
      budget(),
      5,
    );
    expect(seen).toEqual(["https://api.x/a"]);
    expect(out).toEqual({ items: [1], complete: false });
  });
});

describe("runReviewPassIsolated", () => {
  test("an error inside the isolated pass is logged and does not throw", async () => {
    const logged: unknown[] = [];
    const logger = { warn: (...a: unknown[]) => logged.push(a) } as never;
    await runReviewPassIsolated("github", logger, () => Promise.reject(new Error("boom")));
    await runReviewPassIsolated("github", logger, () =>
      Promise.reject(new RateLimitError(new Date(), "slow")),
    );
    expect(logged).toHaveLength(2);
  });
});

describe("reconcileChildren", () => {
  test("reconcile deletes only children missing from the kept set", () => {
    const deleted: string[] = [];
    const caps = {
      listChildItems: () => [
        { id: "s:a", externalId: "a", type: "review" },
        { id: "s:b", externalId: "b", type: "review" },
      ],
      deleteItemById: (id: string) => deleted.push(id),
    };
    reconcileChildren(caps, "s:pr", new Set(["a"]), ["review"]);
    expect(deleted).toEqual(["s:b"]);
  });
});

describe("reviewPassOrder", () => {
  const pr = (id: string, updatedAtMs: number, fetchedAtMs: number | null) => ({
    id,
    updatedAtMs,
    fetchedAtMs,
  });
  const ids = (xs: ReadonlyArray<{ id: string }>) => xs.map((x) => x.id);

  test("never-fetched and updated-since-fetch come first, newest first", () => {
    const out = reviewPassOrder([
      pr("fresh-old", 100, 500),
      pr("never", 200, null),
      pr("updated", 900, 300),
      pr("never-newer", 950, null),
    ]);
    expect(ids(out)).toEqual(["never-newer", "updated", "never", "fresh-old"]);
  });

  test("the unchanged rest rotate, the longest since a full fetch first, and none is skipped", () => {
    const out = reviewPassOrder([
      pr("recent", 50, 900),
      pr("long-ago", 60, 100),
      pr("mid", 70, 500),
    ]);
    expect(ids(out)).toEqual(["long-ago", "mid", "recent"]);
  });

  test("a PR updated exactly at its fetch time counts as fetched; ties keep input order", () => {
    const out = reviewPassOrder([pr("a", 100, 100), pr("b", 100, 100), pr("c", 100, null)]);
    expect(ids(out)).toEqual(["c", "a", "b"]);
  });

  test("an empty set orders to empty", () => {
    expect(reviewPassOrder([])).toEqual([]);
  });
});
