import { describe, expect, test } from "bun:test";
import pino from "pino";

import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import { type BqCall, type BqDeps, runBqQuery } from "./bq-query.ts";

const ctx = {
  logger: pino({ level: "silent" }),
  rateLimiter: new ProviderRateLimiter({
    gcp_billing: { requestsPerMinute: 100000, burstSize: 1000 },
  }),
} as unknown as SyncContext;

const CALL: BqCall = {
  serviceId: "gcp_billing",
  limiter: "gcp_billing",
  noun: "jobs",
  gaps: { access: "no access", notFound: "not found", refused: "refused", bytes: "too many bytes" },
};

type Reply = { status?: number; body: Record<string, unknown> };

/** A scripted BigQuery: answers each request with the next reply and records what was sent. */
function scripted(replies: Reply[]) {
  const sent: { url: string; body: Record<string, unknown> | null }[] = [];
  let i = 0;
  const deps: BqDeps = {
    token: "tok",
    fetch: (async (url: string, init?: RequestInit) => {
      sent.push({
        url,
        body:
          init?.body === undefined
            ? null
            : (JSON.parse(String(init.body)) as Record<string, unknown>),
      });
      const r = replies[Math.min(i, replies.length - 1)] as Reply;
      i += 1;
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }) as unknown as BqDeps["fetch"],
  };
  return { deps, sent };
}

const page = (rows: string[][], over: Record<string, unknown> = {}) => ({
  jobComplete: true,
  jobReference: { projectId: "exec", jobId: "j1", location: "US" },
  schema: { fields: [{ name: "a" }, { name: "b" }] },
  totalRows: String(rows.length),
  rows: rows.map((r) => ({ f: r.map((v) => ({ v })) })),
  ...over,
});

const ARGS = {
  project: "exec",
  sql: "SELECT 1",
  params: [{ name: "from", value: "2026-11-01" }],
  columns: ["a", "b"],
  maxBytesBilled: 1_000_000_000,
  label: "2026-11",
};

describe("runBqQuery", () => {
  test("reads a whole result across pages and returns rows by column", async () => {
    const s = scripted([
      { body: page([["1", "x"]], { totalRows: "2", pageToken: "p2" }) },
      { body: page([["2", "y"]], { totalRows: "2" }) },
    ]);
    const r = await runBqQuery(ctx, s.deps, CALL, ARGS);
    expect(r).toEqual({
      kind: "ok",
      rows: [
        { a: "1", b: "x" },
        { a: "2", b: "y" },
      ],
    });
    expect(s.sent[0]?.url).toBe(
      "https://bigquery.googleapis.com/bigquery/v2/projects/exec/queries",
    );
    expect(s.sent[0]?.body).toMatchObject({
      query: "SELECT 1",
      useLegacySql: false,
      maximumBytesBilled: "1000000000",
      parameterMode: "NAMED",
      queryParameters: [
        {
          name: "from",
          parameterType: { type: "STRING" },
          parameterValue: { value: "2026-11-01" },
        },
      ],
    });
    expect(s.sent[1]?.url).toContain("pageToken=p2");
    expect(s.sent[1]?.url).toContain("location=US");
  });

  test("sends a location only when one is given", async () => {
    const without = scripted([{ body: page([]) }]);
    await runBqQuery(ctx, without.deps, CALL, ARGS);
    expect(without.sent[0]?.body).not.toHaveProperty("location");
    const withLoc = scripted([{ body: page([]) }]);
    await runBqQuery(ctx, withLoc.deps, CALL, { ...ARGS, location: "EU" });
    expect(withLoc.sent[0]?.body).toMatchObject({ location: "EU" });
  });

  test("a page token that repeats, a short result or a missing column is a gap, never a partial read", async () => {
    const stuck = scripted([
      { body: page([["1", "x"]], { totalRows: "9", pageToken: "same" }) },
      { body: page([["2", "y"]], { totalRows: "9", pageToken: "same" }) },
    ]);
    expect((await runBqQuery(ctx, stuck.deps, CALL, ARGS)).kind).toBe("month_gap");
    const short = scripted([{ body: page([["1", "x"]], { totalRows: "3" }) }]);
    expect(await runBqQuery(ctx, short.deps, CALL, ARGS)).toEqual({
      kind: "month_gap",
      reason: "BigQuery returned 1 of 3 jobs rows",
      scanned: true,
    });
    const missing = scripted([{ body: page([], { schema: { fields: [{ name: "a" }] } }) }]);
    expect((await runBqQuery(ctx, missing.deps, CALL, ARGS)).kind).toBe("month_gap");
  });

  test("the caller's gap texts name a refusal", async () => {
    const denied = scripted([{ status: 403, body: { error: { message: "no" } } }]);
    expect(await runBqQuery(ctx, denied.deps, CALL, ARGS)).toEqual({
      kind: "gap",
      reason: "no access",
    });
    const bytes = scripted([
      { status: 400, body: { error: { errors: [{ reason: "bytesBilledLimitExceeded" }] } } },
    ]);
    expect(await runBqQuery(ctx, bytes.deps, CALL, ARGS)).toEqual({
      kind: "gap",
      reason: "too many bytes",
    });
  });
});
