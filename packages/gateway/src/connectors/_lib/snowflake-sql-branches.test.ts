// The Snowflake SQL client's edge branches: malformed answers, refusals, polls and partitions that fail part way.
import { describe, expect, test } from "bun:test";
import pino from "pino";

import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import {
  runSnowflakeStatement,
  SNOWFLAKE_MAX_POLLS,
  type SnowflakeCall,
  type SnowflakeDeps,
} from "./snowflake-sql.ts";

type Penalty = { provider: string; ms: number };

/** A fresh limiter per test, so a 429 penalty never delays another request; penalties are recorded. */
function freshCtx(): { ctx: SyncContext; penalties: Penalty[] } {
  const penalties: Penalty[] = [];
  const limiter = new ProviderRateLimiter({
    snowflake_usage: { requestsPerMinute: 100000, burstSize: 1000 },
  });
  const rateLimiter = {
    acquire: (p: Parameters<ProviderRateLimiter["acquire"]>[0]) => limiter.acquire(p),
    penalise: (provider: string, ms: number) => {
      penalties.push({ provider, ms });
    },
  };
  const ctx = { logger: pino({ level: "silent" }), rateLimiter } as unknown as SyncContext;
  return { ctx, penalties };
}

const CALL: SnowflakeCall = {
  serviceId: "snowflake_usage",
  limiter: "snowflake_usage",
  noun: "usage",
  gaps: { access: "no access", refused: (code) => `refused (${code})` },
};

/** One scripted answer: a JSON body, raw text, extra headers, or a thrown value. */
type Answer = {
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
  throws?: unknown;
};

function scripted(answers: Answer[]) {
  const urls: string[] = [];
  const bodies: (string | undefined)[] = [];
  let i = 0;
  const deps: SnowflakeDeps = {
    fetch: async (url, init) => {
      urls.push(url);
      bodies.push(init?.body === undefined ? undefined : String(init.body));
      const a = answers[Math.min(i, answers.length - 1)] as Answer;
      i += 1;
      if (a.throws !== undefined) throw a.throws;
      const text = a.text ?? JSON.stringify(a.body ?? {});
      return new Response(text, { status: a.status ?? 200, headers: a.headers ?? {} });
    },
    sleep: async () => {},
    requestId: () => "req-1",
  };
  return { deps, urls, bodies };
}

const ARGS = {
  host: "https://xy12345.snowflakecomputing.com",
  jwt: "a.b.c",
  statement: "SELECT 1",
  bindings: ["2026-11-01T00:00:00Z"],
  warehouse: "COST_WH",
  columns: ["charge_day", "credits"],
  label: "2026-11",
};

const ROW_TYPE = [{ name: "CHARGE_DAY" }, { name: "CREDITS" }];

const run = (answers: Answer[]) => {
  const s = scripted(answers);
  const { ctx, penalties } = freshCtx();
  return runSnowflakeStatement(ctx, s.deps, CALL, ARGS).then((r) => ({ r, s, penalties }));
};

describe("runSnowflakeStatement: request shape", () => {
  test("no role is sent when none is configured", async () => {
    const { r, s } = await run([
      { body: { resultSetMetaData: { rowType: ROW_TYPE }, data: [["2026-11-03", "1"]] } },
    ]);
    expect(r).toEqual({ kind: "ok", rows: [{ charge_day: "2026-11-03", credits: "1" }] });
    const posted = JSON.parse(String(s.bodies[0])) as Record<string, unknown>;
    expect("role" in posted).toBe(false);
  });
});

describe("runSnowflakeStatement: the first answer", () => {
  test("a fetch that throws a non-Error value retries", async () => {
    const { r } = await run([{ throws: "boom" }]);
    expect(r).toEqual({ kind: "retry" });
  });

  test("a 200 whose body is not JSON (or not an object) is a retry, not a read", async () => {
    expect((await run([{ text: "not json" }])).r).toEqual({ kind: "retry" });
    expect((await run([{ text: "[1,2]" }])).r).toEqual({ kind: "retry" });
  });

  test("403 is the access gap", async () => {
    expect((await run([{ status: 403 }])).r).toEqual({ kind: "gap", reason: "no access" });
  });

  test("a 422 whose code is not numeric (or absent) names 'unknown' and is marked scanned", async () => {
    expect((await run([{ status: 422, body: { code: "abc" } }])).r).toEqual({
      kind: "gap",
      reason: "refused (unknown)",
      scanned: true,
    });
    expect((await run([{ status: 422, text: "oops" }])).r).toEqual({
      kind: "gap",
      reason: "refused (unknown)",
      scanned: true,
    });
    expect((await run([{ status: 422, body: { code: 2003 } }])).r).toMatchObject({
      reason: "refused (unknown)",
    });
  });

  test("a 429 honours a numeric retry-after, else falls back to 60 s", async () => {
    const withHeader = await run([{ status: 429, headers: { "retry-after": "7" } }]);
    expect(withHeader.r).toEqual({ kind: "retry" });
    expect(withHeader.penalties).toEqual([{ provider: "snowflake_usage", ms: 7000 }]);
    const garbage = await run([{ status: 429, headers: { "retry-after": "soon" } }]);
    expect(garbage.penalties).toEqual([{ provider: "snowflake_usage", ms: 60_000 }]);
    const zero = await run([{ status: 429, headers: { "retry-after": "0" } }]);
    expect(zero.penalties).toEqual([{ provider: "snowflake_usage", ms: 60_000 }]);
    const none = await run([{ status: 429 }]);
    expect(none.penalties).toEqual([{ provider: "snowflake_usage", ms: 60_000 }]);
  });

  test("a 500 is a plain retry, not marked scanned", async () => {
    expect((await run([{ status: 500 }])).r).toEqual({ kind: "retry" });
  });
});

describe("runSnowflakeStatement: polling", () => {
  test("a 202 with no usable handle is a scanned retry and is never polled", async () => {
    const missing = await run([{ status: 202, body: {} }]);
    expect(missing.r).toEqual({ kind: "retry", scanned: true });
    expect(missing.s.urls).toHaveLength(1);
    const bad = await run([{ status: 202, body: { statementHandle: "h/../x" } }]);
    expect(bad.r).toEqual({ kind: "retry", scanned: true });
    const notString = await run([{ status: 202, body: { statementHandle: 42 } }]);
    expect(notString.r).toEqual({ kind: "retry", scanned: true });
  });

  test("a poll whose request throws is a scanned retry", async () => {
    const { r } = await run([
      { status: 202, body: { statementHandle: "h1" } },
      { throws: new Error("reset") },
    ]);
    expect(r).toEqual({ kind: "retry", scanned: true });
  });

  test("a poll answering a refusal keeps the refusal, marked scanned", async () => {
    const { r } = await run([
      { status: 202, body: { statementHandle: "h1" } },
      { status: 422, body: { code: "002043" } },
    ]);
    expect(r).toEqual({ kind: "gap", reason: "refused (002043)", scanned: true });
    const denied = await run([{ status: 202, body: { statementHandle: "h1" } }, { status: 401 }]);
    expect(denied.r).toEqual({ kind: "gap", reason: "no access", scanned: true });
  });

  test("a poll answering 200 with an unreadable body is a scanned retry", async () => {
    const { r, s } = await run([
      { status: 202, body: { statementHandle: "h1" } },
      { status: 200, text: "garbage" },
    ]);
    expect(r).toEqual({ kind: "retry", scanned: true });
    expect(s.urls).toHaveLength(2);
  });

  test("a statement still running at the poll limit is cancelled", async () => {
    const { r, s } = await run([{ status: 202, body: { statementHandle: "h1" } }]);
    expect(r).toMatchObject({ kind: "month_gap", scanned: true });
    expect(s.urls).toHaveLength(1 + SNOWFLAKE_MAX_POLLS + 1);
    expect(s.urls.at(-1)).toBe(
      "https://xy12345.snowflakecomputing.com/api/v2/statements/h1/cancel",
    );
  });
});

describe("runSnowflakeStatement: reading the result", () => {
  test("no metadata at all is a missing-columns gap", async () => {
    const { r } = await run([{ body: { data: [] } }]);
    expect(r).toMatchObject({ kind: "month_gap", scanned: true });
    expect(JSON.stringify(r)).toContain("without the columns");
  });

  test("a rowType that is not an array, or fields without a name, are missing columns", async () => {
    const notArray = await run([{ body: { resultSetMetaData: { rowType: "x" }, data: [] } }]);
    expect(notArray.r).toMatchObject({ kind: "month_gap", scanned: true });
    const unnamed = await run([
      {
        body: {
          resultSetMetaData: { rowType: [{ name: 1 }, "CREDITS", { name: "CREDITS" }] },
          data: [],
        },
      },
    ]);
    expect(unnamed.r).toMatchObject({ kind: "month_gap", scanned: true });
  });

  test("no partitionInfo, no numRows and no data reads as one empty partition", async () => {
    const { r, s } = await run([{ body: { resultSetMetaData: { rowType: ROW_TYPE } } }]);
    expect(r).toEqual({ kind: "ok", rows: [] });
    expect(s.urls).toHaveLength(1);
  });

  test("a later partition without a handle on the first answer is a scanned retry", async () => {
    const { r } = await run([
      {
        body: {
          resultSetMetaData: { rowType: ROW_TYPE, partitionInfo: [{}, {}] },
          data: [["2026-11-03", "1"]],
        },
      },
    ]);
    expect(r).toEqual({ kind: "retry", scanned: true });
  });

  const twoPartitions = {
    statementHandle: "h1",
    resultSetMetaData: { rowType: ROW_TYPE, partitionInfo: [{}, {}] },
    data: [["2026-11-03", "1"]],
  };

  test("a later partition whose request throws is a scanned retry", async () => {
    const { r } = await run([{ body: twoPartitions }, { throws: new Error("reset") }]);
    expect(r).toEqual({ kind: "retry", scanned: true });
  });

  test("a later partition answering 403 is the access gap, marked scanned", async () => {
    const { r } = await run([{ body: twoPartitions }, { status: 403 }]);
    expect(r).toEqual({ kind: "gap", reason: "no access", scanned: true });
  });

  test("a later partition with no data array adds no rows", async () => {
    const { r } = await run([{ body: twoPartitions }, { body: { data: "x" } }]);
    expect(r).toEqual({ kind: "ok", rows: [{ charge_day: "2026-11-03", credits: "1" }] });
  });

  test("a row that is not an array, or of the wrong length, is unreadable", async () => {
    const meta = { rowType: ROW_TYPE, numRows: 1 };
    const notArray = await run([{ body: { resultSetMetaData: meta, data: ["x"] } }]);
    expect(notArray.r).toMatchObject({ kind: "month_gap", scanned: true });
    expect(JSON.stringify(notArray.r)).toContain("could not be read");
    const short = await run([{ body: { resultSetMetaData: meta, data: [["2026-11-03"]] } }]);
    expect(short.r).toMatchObject({ kind: "month_gap", scanned: true });
  });

  test("a cell that is not a string or null is unreadable; a null cell is kept", async () => {
    const meta = { rowType: ROW_TYPE, numRows: 1 };
    const numeric = await run([{ body: { resultSetMetaData: meta, data: [["2026-11-03", 1.5]] } }]);
    expect(numeric.r).toMatchObject({ kind: "month_gap", scanned: true });
    expect(JSON.stringify(numeric.r)).toContain("could not be read");
    const nulled = await run([{ body: { resultSetMetaData: meta, data: [["2026-11-03", null]] } }]);
    expect(nulled.r).toEqual({ kind: "ok", rows: [{ charge_day: "2026-11-03", credits: null }] });
  });
});
