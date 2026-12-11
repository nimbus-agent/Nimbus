import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../../sync/types.ts";
import { fetchReviewPage, type ReviewPageSpec } from "./review-pass.ts";

/** The shared page fetcher GitHub, GitLab and Bitbucket's review passes use. */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const penalties: number[] = [];
const ctx = {
  rateLimiter: { penalise: (_p: string, ms: number) => penalties.push(ms) },
} as unknown as Parameters<typeof fetchReviewPage>[0];
const URL_ = "https://forge.example/api/things";

const spec = (extra: Partial<ReviewPageSpec> = {}): ReviewPageSpec => ({
  label: "Forge review pass",
  service: "github",
  headers: { Authorization: "Bearer secret-token" },
  nextUrl: () => null,
  ...extra,
});

function reply(res: Response | (() => Promise<Response>)): void {
  globalThis.fetch = (() =>
    typeof res === "function" ? res() : Promise.resolve(res)) as unknown as typeof fetch;
}

describe("fetchReviewPage", () => {
  test("429 penalises the limiter and throws a RateLimitError", async () => {
    penalties.length = 0;
    reply(new Response("x", { status: 429, headers: { "retry-after": "30" } }));
    await expect(fetchReviewPage(ctx, spec(), URL_)).rejects.toBeInstanceOf(RateLimitError);
    expect(penalties).toHaveLength(1);
    expect(penalties[0]).toBeGreaterThanOrEqual(1000);
  });

  test("401 is an UnauthenticatedError; another status carries only its code", async () => {
    reply(new Response("x", { status: 401 }));
    await expect(fetchReviewPage(ctx, spec(), URL_)).rejects.toBeInstanceOf(UnauthenticatedError);
    reply(new Response("secret body", { status: 500 }));
    await expect(fetchReviewPage(ctx, spec(), URL_)).rejects.toThrow("Forge review pass: HTTP 500");
  });

  test("a transport failure is replaced by a fixed message carrying no host", async () => {
    reply(() => Promise.reject(new Error("connect ECONNREFUSED forge.example secret-token")));
    const err = await fetchReviewPage(ctx, spec(), URL_).catch((e: unknown) => e);
    expect((err as Error).message).toBe("Forge review pass: request failed");
  });

  test("a 404 runs onNotFound and answers an empty page; without one it throws", async () => {
    let missing = 0;
    reply(new Response("x", { status: 404 }));
    const page = await fetchReviewPage(ctx, spec({ onNotFound: () => missing++ }), URL_);
    expect(page).toEqual({ items: [], next: null });
    expect(missing).toBe(1);
    await expect(fetchReviewPage(ctx, spec(), URL_)).rejects.toThrow("HTTP 404");
  });

  test("items come from itemsOf, non-records are dropped, and next comes from nextUrl", async () => {
    reply(
      new Response(JSON.stringify({ values: [{ a: 1 }, 7, null], next: "n" }), { status: 200 }),
    );
    const page = await fetchReviewPage(
      ctx,
      spec({
        itemsOf: (p) => (p as { values: unknown[] }).values,
        nextUrl: (_r, _u, p) => (p as { next: string }).next,
      }),
      URL_,
    );
    expect(page).toEqual({ items: [{ a: 1 }], next: "n" });
  });

  test("a body that is not a page, or not JSON, throws", async () => {
    reply(new Response("{}", { status: 200 }));
    await expect(fetchReviewPage(ctx, spec(), URL_)).rejects.toThrow("not a list");
    reply(new Response("<html>", { status: 200 }));
    await expect(fetchReviewPage(ctx, spec(), URL_)).rejects.toThrow("invalid JSON");
  });
});
