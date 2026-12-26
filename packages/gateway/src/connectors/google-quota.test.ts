import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError } from "../sync/types.ts";
import { createOAuthConnectorTestSetup } from "../testing/bun-test-support.ts";
import { googleQuotaWaitMs } from "./google-quota.ts";
import { fetchGoogleJson, GoogleHttpError } from "./google-sync-shared.ts";

const GMAIL_QUOTA =
  "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user' of " +
  "service 'gmail.googleapis.com' for consumer 'project_number:123456789012'.";

const body = (error: unknown): string => JSON.stringify({ error });
const waitFor = (status: number, text: string, headers: Record<string, string> = {}) =>
  googleQuotaWaitMs(new Response(text, { status, headers }), text);

describe("googleQuotaWaitMs", () => {
  test.each([
    ["the usage-limits reason", { errors: [{ reason: "rateLimitExceeded" }] }],
    ["the per-user reason", { errors: [{ reason: "userRateLimitExceeded" }] }],
    ["the ErrorInfo reason", { details: [null, { reason: "RATE_LIMIT_EXCEEDED" }] }],
    ["the gRPC status", { status: "RESOURCE_EXHAUSTED" }],
    ["the metric message alone", { message: GMAIL_QUOTA }],
  ])("a 403 with %s waits a minute", (_name, error) => {
    expect(waitFor(403, body(error))).toBe(60_000);
  });

  test("a daily quota waits an hour", () => {
    expect(waitFor(403, body({ errors: [{ reason: "dailyLimitExceeded" }] }))).toBe(3_600_000);
    expect(waitFor(429, body({ message: "Quota exceeded: Queries per day" }))).toBe(3_600_000);
  });

  test("a 429 is one whatever its body, and Retry-After is used up to an hour", () => {
    expect(waitFor(429, "<html>")).toBe(60_000);
    expect(waitFor(429, "", { "retry-after": "7" })).toBe(7_000);
    expect(waitFor(429, "", { "retry-after": "999999" })).toBe(3_600_000);
    for (const bad of ["0", "-3", "soon", "Wed, 21 Oct 2015 07:28:00 GMT"]) {
      expect(waitFor(429, "", { "retry-after": bad })).toBe(60_000);
    }
  });

  test("Retry-After may be a date", () => {
    const inMs = (ms: number): number | undefined =>
      waitFor(429, "", { "retry-after": new Date(Date.now() + ms).toUTCString() });
    // The header has whole seconds.
    expect(inMs(600_000)).toBeWithin(590_000, 600_001);
    expect(inMs(24 * 3_600_000)).toBe(3_600_000);
  });

  test.each([
    [403, { errors: [{ reason: "insufficientPermissions" }], message: "Insufficient Permission" }],
    [403, { errors: [{ reason: "exportSizeLimitExceeded" }] }],
    [403, { errors: [{ reason: "storageQuotaExceeded" }] }],
    [404, { errors: [{ reason: "rateLimitExceeded" }] }],
    [500, { status: "RESOURCE_EXHAUSTED" }],
  ])("%i %j is not a quota answer", (status, error) => {
    expect(waitFor(status, body(error))).toBeUndefined();
  });

  test("a 403 without a readable error is not one", () => {
    for (const text of ["", "<html>", "[]", '{"error":"x"}']) {
      expect(waitFor(403, text)).toBeUndefined();
    }
  });
});

describe("a Google request over quota", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("is a rate limit, and its text names no project", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google");
    globalThis.fetch = (async () =>
      new Response(body({ message: GMAIL_QUOTA }), { status: 403 })) as unknown as typeof fetch;
    const before = Date.now();
    const err = await fetchGoogleJson(ctx, "tok", "https://example.com", "Gmail").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RateLimitError);
    const limited = err as RateLimitError;
    expect(limited.message).toBe("Gmail: rate limited (403)");
    expect(limited.retryAfter.getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });

  test("a refused permission stays an HTTP failure", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google");
    globalThis.fetch = (async () =>
      new Response(body({ message: "Insufficient Permission" }), {
        status: 403,
      })) as unknown as typeof fetch;
    await expect(
      fetchGoogleJson(ctx, "tok", "https://example.com", "Gmail"),
    ).rejects.toBeInstanceOf(GoogleHttpError);
  });
});
