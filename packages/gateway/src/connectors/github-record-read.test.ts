import { expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { createMemoryIndexDb } from "./connector-sync-test-helpers.ts";
import { isNotShownStatus, readGithubRecord } from "./github-record-read.ts";
import { RECORD_RETRY_MS, RecordRetryLater } from "./github-sync/record-retry.ts";
import { feedSession } from "./testing/github-feed-world.ts";

const URL_1 = "https://api.github.com/repos/a/b/pulls/1";
const answering = (make: () => Response): typeof fetch =>
  (() => Promise.resolve(make())) as unknown as typeof fetch;

function read(fetchImpl: typeof fetch, timeoutMs?: number) {
  const { ctx } = feedSession(createMemoryIndexDb());
  return readGithubRecord(ctx, { url: URL_1, pat: "p", label: "test read", timeoutMs, fetchImpl });
}

test("a request that never answers ends at the deadline", async () => {
  const never = (() => new Promise(() => {})) as unknown as typeof fetch;
  await expect(read(never, 20)).rejects.toThrow("GitHub test read request timed out");
});

test("a body that is no record, and a plain refusal, give no record but a status", async () => {
  expect(await read(answering(() => new Response("nope")))).toEqual({
    rec: undefined,
    status: 200,
  });
  expect(await read(answering(() => Response.json([1])))).toEqual({ rec: undefined, status: 200 });
  expect(await read(answering(() => new Response("SAML", { status: 403 })))).toEqual({
    rec: undefined,
    status: 403,
  });
});

test("a 403 that says rate limit, and a 401, are thrown", async () => {
  const limited = answering(() => new Response("secondary rate limit", { status: 403 }));
  await expect(read(limited)).rejects.toBeInstanceOf(RateLimitError);
  await expect(read(answering(() => new Response("", { status: 401 })))).rejects.toThrow(/401/);
});

test.each([
  [401, UnauthenticatedError],
  [429, RateLimitError],
] as const)(
  "a %i counts before its body, even when the body breaks or never ends",
  async (status, kind) => {
    const broken = new ReadableStream({ start: (c) => c.error(new Error("reset")) });
    await expect(read(answering(() => new Response(broken, { status })))).rejects.toBeInstanceOf(
      kind,
    );
    const endless = new ReadableStream({ start: () => {} });
    const answer = read(
      answering(() => new Response(endless, { status })),
      200,
    );
    await expect(answer).rejects.toBeInstanceOf(kind);
  },
);

test("only 404, 410 and 451 mean that GitHub does not show the record", () => {
  expect([404, 410, 451, 200, 403, 500].filter(isNotShownStatus)).toEqual([404, 410, 451]);
});

test("a failed row waits an hour, on its own instance only", () => {
  const retry = new RecordRetryLater();
  retry.failed("https://github.com", "a/b#1", 1000);
  expect(retry.waiting("https://github.com", 1000)).toEqual(["a/b#1"]);
  expect(retry.waiting("https://ghe.example.com", 1000)).toEqual([]);
  expect(retry.waiting("https://github.com", 1000 + RECORD_RETRY_MS)).toEqual([]);
});

test("a body over the size limit gives no record, and a 403 with one is a plain refusal", async () => {
  const huge = `{"a":"${"x".repeat(17 * 1024 * 1024)}"}`;
  expect(await read(answering(() => new Response(huge)))).toEqual({ rec: undefined, status: 200 });
  expect(await read(answering(() => new Response(huge, { status: 403 })))).toEqual({
    rec: undefined,
    status: 403,
  });
});
