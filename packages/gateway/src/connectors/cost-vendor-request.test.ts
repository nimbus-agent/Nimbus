import { describe, expect, test } from "bun:test";
import type { SyncContext } from "../sync/types.ts";
import { costVendorRequest } from "./cost-vendor-request.ts";
import { RedirectRefusedError } from "./same-origin-fetch.ts";

function limiterSpy() {
  const calls: string[] = [];
  const ctx = {
    rateLimiter: {
      acquire: async (p: string) => {
        calls.push(`acquire ${p}`);
      },
      penalise: (p: string, ms: number) => {
        calls.push(`penalise ${p} ${String(ms)}`);
      },
    },
  } as unknown as SyncContext;
  return { ctx, calls };
}

const answer = (status: number, body: string, headers?: Record<string, string>) => async () =>
  new Response(body, { status, ...(headers === undefined ? {} : { headers }) });

describe("one request of a CI vendor's cost read", () => {
  test("takes its turn at the limiter before sending, and reads a success as JSON", async () => {
    const { ctx, calls } = limiterSpy();
    const reply = await costVendorRequest(ctx, "gitlab", async () => {
      calls.push("send");
      return new Response('{"a":1}');
    });
    expect(reply).toEqual({ kind: "body", body: { a: 1 } });
    expect(calls).toEqual(["acquire gitlab", "send"]);
  });

  test("a 429 penalises for the Retry-After seconds, or for a minute without a usable value", async () => {
    const cases: Array<[Record<string, string> | undefined, number]> = [
      [{ "retry-after": "7" }, 7000],
      [{ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }, 60_000],
      [{ "retry-after": "0" }, 60_000],
      [undefined, 60_000],
    ];
    for (const [headers, ms] of cases) {
      const { ctx, calls } = limiterSpy();
      expect(await costVendorRequest(ctx, "jenkins", answer(429, "", headers))).toEqual({
        kind: "limited",
      });
      expect(calls).toEqual(["acquire jenkins", `penalise jenkins ${String(ms)}`]);
    }
  });

  test("another failing status is handed back, and a success that is not JSON is unreadable", async () => {
    const { ctx } = limiterSpy();
    expect(await costVendorRequest(ctx, "bitbucket", answer(403, "no"))).toEqual({
      kind: "status",
      status: 403,
    });
    expect(await costVendorRequest(ctx, "bitbucket", answer(200, "<html>"))).toEqual({
      kind: "unreadable",
    });
  });

  test("a refused redirect is a reply; any other failure to send is thrown", async () => {
    const { ctx } = limiterSpy();
    const refused = await costVendorRequest(ctx, "gitlab", async () => {
      throw new RedirectRefusedError();
    });
    expect(refused).toEqual({ kind: "redirected" });
    await expect(
      costVendorRequest(ctx, "gitlab", async () => {
        throw new TypeError("network down");
      }),
    ).rejects.toThrow("network down");
  });
});
