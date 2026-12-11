import { describe, expect, test } from "bun:test";
import pino from "pino";

import type { SyncContext } from "../../sync/types.ts";
import {
  BQ_QUERY_MAX_PAGES,
  BQ_QUERY_MAX_POLLS,
  type BqCall,
  type BqDeps,
  runBqQuery,
} from "./bq-query.ts";

/** A limiter that records every penalty, so a 429 can be asserted on its back-off, not just its outcome. */
function makeCtx() {
  const penalties: number[] = [];
  const ctx = {
    logger: pino({ level: "silent" }),
    rateLimiter: {
      acquire: async () => {},
      penalise: (_p: string, ms: number) => {
        penalties.push(ms);
      },
    },
  } as unknown as SyncContext;
  return { ctx, penalties };
}

const CALL: BqCall = {
  serviceId: "gcp_billing",
  limiter: "gcp_billing",
  noun: "jobs",
  gaps: { access: "no access", notFound: "not found", refused: "refused", bytes: "too many bytes" },
};

const ARGS = {
  project: "exec",
  sql: "SELECT 1",
  params: [],
  columns: ["a"],
  maxBytesBilled: 1,
  label: "2026-11",
};

type Reply =
  | { status?: number; body?: unknown; text?: string; headers?: Record<string, string> }
  | "throw";

function scripted(replies: Reply[]) {
  const urls: string[] = [];
  let i = 0;
  const deps: BqDeps = {
    token: "tok",
    fetch: (async (url: string) => {
      urls.push(url);
      const r = replies[Math.min(i, replies.length - 1)] as Reply;
      i += 1;
      if (r === "throw") throw new Error("network down");
      return new Response(r.text ?? JSON.stringify(r.body ?? {}), {
        status: r.status ?? 200,
        ...(r.headers === undefined ? {} : { headers: r.headers }),
      });
    }) as unknown as BqDeps["fetch"],
  };
  return { deps, urls };
}

const done = (rows: string[][], over: Record<string, unknown> = {}) => ({
  jobComplete: true,
  jobReference: { projectId: "exec", jobId: "j1" },
  schema: { fields: [{ name: "a" }] },
  totalRows: String(rows.length),
  rows: rows.map((r) => ({ f: r.map((v) => ({ v })) })),
  ...over,
});
const pending = (over: Record<string, unknown> = {}) => ({
  jobComplete: false,
  jobReference: { projectId: "other", jobId: "j1", location: "EU" },
  ...over,
});

describe("bqRequest failure mapping (through runBqQuery)", () => {
  test("a 429 retries and backs off by Retry-After seconds; a bad header backs off 60 s", async () => {
    const a = makeCtx();
    const s1 = scripted([{ status: 429, body: {}, headers: { "retry-after": "7" } }]);
    expect(await runBqQuery(a.ctx, s1.deps, CALL, ARGS)).toEqual({ kind: "retry" });
    expect(a.penalties).toEqual([7000]);
    const b = makeCtx();
    const s2 = scripted([{ status: 429, body: {}, headers: { "retry-after": "soon" } }]);
    await runBqQuery(b.ctx, s2.deps, CALL, ARGS);
    expect(b.penalties).toEqual([60_000]);
    const c = makeCtx();
    const s3 = scripted([{ status: 429, body: {}, headers: { "retry-after": "0" } }]);
    await runBqQuery(c.ctx, s3.deps, CALL, ARGS);
    expect(c.penalties).toEqual([60_000]);
  });

  test("a quota reason on a 500 is a back-off too, via the error status or an errors[] reason", async () => {
    const a = makeCtx();
    const s1 = scripted([{ status: 500, body: { error: { status: "RESOURCE_EXHAUSTED" } } }]);
    expect(await runBqQuery(a.ctx, s1.deps, CALL, ARGS)).toEqual({ kind: "retry" });
    expect(a.penalties).toEqual([60_000]);
    const b = makeCtx();
    const s2 = scripted([
      { status: 403, body: { error: { errors: [{ reason: "quotaExceeded" }] } } },
    ]);
    expect(await runBqQuery(b.ctx, s2.deps, CALL, ARGS)).toEqual({ kind: "retry" });
    expect(b.penalties).toHaveLength(1);
  });

  test("a 400 about bytes billed is the bytes gap, any other 400 is a refusal", async () => {
    const bytes = scripted([
      { status: 400, body: { error: { message: "Query exceeded Bytes Billed limit" } } },
    ]);
    expect(await runBqQuery(makeCtx().ctx, bytes.deps, CALL, ARGS)).toEqual({
      kind: "gap",
      reason: "too many bytes",
    });
    const refused = scripted([{ status: 400, body: { error: { message: "bad sql" } } }]);
    expect(await runBqQuery(makeCtx().ctx, refused.deps, CALL, ARGS)).toEqual({
      kind: "gap",
      reason: "refused",
    });
  });

  test("a 401 is the access gap and a 404 on the query itself the not-found gap", async () => {
    const a = scripted([{ status: 401 }]);
    expect(await runBqQuery(makeCtx().ctx, a.deps, CALL, ARGS)).toEqual({
      kind: "gap",
      reason: "no access",
    });
    const nf = scripted([{ status: 404 }]);
    expect(await runBqQuery(makeCtx().ctx, nf.deps, CALL, ARGS)).toEqual({
      kind: "gap",
      reason: "not found",
    });
  });

  test("a 404 on a poll, a 500, a network error, bad JSON and a non-object body all retry", async () => {
    const poll = scripted([{ body: pending() }, { status: 404 }]);
    expect(await runBqQuery(makeCtx().ctx, poll.deps, CALL, ARGS)).toEqual({
      kind: "retry",
      scanned: true,
    });
    for (const reply of [
      { status: 500 },
      "throw" as const,
      { text: "<html>not json" },
      { body: [1, 2] },
    ] satisfies Reply[]) {
      const s = scripted([reply]);
      expect(await runBqQuery(makeCtx().ctx, s.deps, CALL, ARGS)).toEqual({ kind: "retry" });
    }
  });
});

describe("runBqQuery result handling", () => {
  test("an accepted job without a job id is a retry that may have been billed", async () => {
    const s = scripted([{ body: { jobComplete: true } }]);
    expect(await runBqQuery(makeCtx().ctx, s.deps, CALL, ARGS)).toEqual({
      kind: "retry",
      scanned: true,
    });
  });

  test("an unfinished job is polled in its own project and location until it completes", async () => {
    const s = scripted([
      { body: pending() },
      { body: done([["1"]], { jobReference: { jobId: "j1" } }) },
    ]);
    const r = await runBqQuery(makeCtx().ctx, s.deps, CALL, ARGS);
    expect(r).toEqual({ kind: "ok", rows: [{ a: "1" }] });
    expect(s.urls[1]).toContain("/projects/other/queries/j1");
    expect(s.urls[1]).toContain("location=EU");
  });

  test("a job still unfinished after the poll cap is cancelled and reported as a month gap", async () => {
    const s = scripted([{ body: pending() }]);
    const r = await runBqQuery(makeCtx().ctx, s.deps, CALL, ARGS);
    expect(r).toEqual({
      kind: "month_gap",
      reason: "the 2026-11 jobs query did not finish in time and was cancelled",
      scanned: true,
    });
    // the first query, the capped polls, then exactly one cancel
    expect(s.urls).toHaveLength(1 + BQ_QUERY_MAX_POLLS + 1);
    expect(s.urls.at(-1)).toContain("/projects/other/jobs/j1/cancel?location=EU");
  });

  test("a poll whose reply has no job id is a retry", async () => {
    const s = scripted([{ body: pending() }, { body: { jobComplete: false } }]);
    expect(await runBqQuery(makeCtx().ctx, s.deps, CALL, ARGS)).toEqual({
      kind: "retry",
      scanned: true,
    });
  });

  test("a cell that is neither a string nor null makes the month unreadable", async () => {
    const s = scripted([{ body: done([], { totalRows: "1", rows: [{ f: [{ v: 5 }] }] }) }]);
    expect(await runBqQuery(makeCtx().ctx, s.deps, CALL, ARGS)).toEqual({
      kind: "month_gap",
      reason: "BigQuery returned jobs rows that could not be read; that month was not updated",
      scanned: true,
    });
  });

  test("a null cell is kept as null", async () => {
    const s = scripted([{ body: done([], { totalRows: "1", rows: [{ f: [{ v: null }] }] }) }]);
    expect(await runBqQuery(makeCtx().ctx, s.deps, CALL, ARGS)).toEqual({
      kind: "ok",
      rows: [{ a: null }],
    });
  });

  test("a later page that is incomplete or changes the schema is a retry", async () => {
    const incomplete = scripted([
      { body: done([["1"]], { totalRows: "2", pageToken: "p2" }) },
      { body: done([["2"]], { jobComplete: false }) },
    ]);
    expect(await runBqQuery(makeCtx().ctx, incomplete.deps, CALL, ARGS)).toEqual({
      kind: "retry",
      scanned: true,
    });
    const changed = scripted([
      { body: done([["1"]], { totalRows: "2", pageToken: "p2" }) },
      { body: done([["2"]], { schema: { fields: [{ name: "z" }] } }) },
    ]);
    expect(await runBqQuery(makeCtx().ctx, changed.deps, CALL, ARGS)).toEqual({
      kind: "retry",
      scanned: true,
    });
  });

  test("a result longer than the page cap is a month gap naming the cap", async () => {
    let n = 0;
    const deps: BqDeps = {
      token: "t",
      fetch: (async () => {
        n += 1;
        return new Response(
          JSON.stringify(done([["1"]], { totalRows: "999999", pageToken: `p${String(n)}` })),
        );
      }) as unknown as BqDeps["fetch"],
    };
    const r = await runBqQuery(makeCtx().ctx, deps, CALL, ARGS);
    expect(r).toMatchObject({ kind: "month_gap", scanned: true });
    expect((r as { reason: string }).reason).toBe(
      `the 2026-11 jobs result is longer than ${String(BQ_QUERY_MAX_PAGES * 10_000)} rows; that month was not updated`,
    );
  });
});
