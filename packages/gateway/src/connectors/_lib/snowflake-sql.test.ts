import { describe, expect, test } from "bun:test";
import pino from "pino";

import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import { runSnowflakeStatement, type SnowflakeCall, type SnowflakeDeps } from "./snowflake-sql.ts";

/** A fresh limiter per context, so one test's 429 penalty never delays another request. */
const freshCtx = (): SyncContext =>
  ({
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      snowflake_usage: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
  }) as unknown as SyncContext;
const ctx = freshCtx();

const CALL: SnowflakeCall = {
  serviceId: "snowflake_usage",
  limiter: "snowflake_usage",
  noun: "usage",
  gaps: {
    access: "no access",
    refused: (code) => `refused (${code})`,
  },
};

type Answer = { status: number; body?: unknown };
type Sent = { url: string; method: string; headers: Headers; body: Record<string, unknown> | null };

function scripted(answers: Answer[]) {
  const sent: Sent[] = [];
  const slept: number[] = [];
  let i = 0;
  const deps: SnowflakeDeps = {
    fetch: async (url, init) => {
      sent.push({
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body:
          init?.body === undefined
            ? null
            : (JSON.parse(String(init.body)) as Record<string, unknown>),
      });
      const a = answers[Math.min(i, answers.length - 1)] as Answer;
      i += 1;
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
    },
    sleep: async (ms) => {
      slept.push(ms);
    },
    requestId: () => "req-1",
  };
  return { deps, sent, slept };
}

/** A finished result: Snowflake folds unquoted aliases to uppercase. */
const result = (rows: (string | null)[][], partitions = 1, numRows = rows.length) => ({
  statementHandle: "h1",
  resultSetMetaData: {
    numRows,
    rowType: [{ name: "CHARGE_DAY" }, { name: "CREDITS" }],
    partitionInfo: Array.from({ length: partitions }, () => ({ rowCount: rows.length })),
  },
  data: rows,
});

const ARGS = {
  host: "https://xy12345.us-east-2.aws.snowflakecomputing.com",
  jwt: "a.b.c",
  statement: "SELECT 1",
  bindings: ["2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z"],
  warehouse: "COST_WH",
  role: "COST_READER",
  columns: ["charge_day", "credits"],
  label: "2026-11",
};

describe("runSnowflakeStatement", () => {
  test("a finished statement: rows by (case-insensitive) column; the request carries the JWT, UTC and the bindings", async () => {
    const s = scripted([{ status: 200, body: result([["2026-11-03", "1.5"]]) }]);
    expect(await runSnowflakeStatement(ctx, s.deps, CALL, ARGS)).toEqual({
      kind: "ok",
      rows: [{ charge_day: "2026-11-03", credits: "1.5" }],
    });
    const post = s.sent[0] as Sent;
    expect(post.url).toBe(
      "https://xy12345.us-east-2.aws.snowflakecomputing.com/api/v2/statements?requestId=req-1",
    );
    expect(post.method).toBe("POST");
    expect(post.headers.get("authorization")).toBe("Bearer a.b.c");
    expect(post.headers.get("x-snowflake-authorization-token-type")).toBe("KEYPAIR_JWT");
    expect(post.body).toMatchObject({
      statement: "SELECT 1",
      warehouse: "COST_WH",
      role: "COST_READER",
      bindings: {
        "1": { type: "TEXT", value: "2026-11-01T00:00:00Z" },
        "2": { type: "TEXT", value: "2026-12-01T00:00:00Z" },
      },
      parameters: { TIMEZONE: "UTC", TIMESTAMP_LTZ_INPUT_FORMAT: "AUTO" },
    });
  });

  test("a running statement is polled after a wait, then read", async () => {
    const s = scripted([
      { status: 202, body: { statementHandle: "h1" } },
      { status: 202, body: { statementHandle: "h1" } },
      { status: 200, body: result([["2026-11-03", "2"]]) },
    ]);
    const r = await runSnowflakeStatement(ctx, s.deps, CALL, ARGS);
    expect(r.kind).toBe("ok");
    expect(s.slept).toEqual([5000, 5000]);
    expect(s.sent[1]?.url).toBe(
      "https://xy12345.us-east-2.aws.snowflakecomputing.com/api/v2/statements/h1",
    );
  });

  test("a statement that never finishes is cancelled and the month is a gap, marked scanned", async () => {
    const s = scripted([{ status: 202, body: { statementHandle: "h1" } }]);
    const r = await runSnowflakeStatement(ctx, s.deps, CALL, ARGS);
    expect(r).toMatchObject({ kind: "month_gap", scanned: true });
    expect(s.sent.at(-1)?.url).toBe(
      "https://xy12345.us-east-2.aws.snowflakecomputing.com/api/v2/statements/h1/cancel",
    );
  });

  test("later partitions are fetched from 1 and the total is checked against numRows", async () => {
    const ok = scripted([
      { status: 200, body: result([["2026-11-03", "1"]], 2, 2) },
      { status: 200, body: { data: [["2026-11-04", "2"]] } },
    ]);
    const r = await runSnowflakeStatement(ctx, ok.deps, CALL, ARGS);
    expect(r).toEqual({
      kind: "ok",
      rows: [
        { charge_day: "2026-11-03", credits: "1" },
        { charge_day: "2026-11-04", credits: "2" },
      ],
    });
    expect(ok.sent[1]?.url).toContain("/api/v2/statements/h1?partition=1");
    const short = scripted([
      { status: 200, body: result([["2026-11-03", "1"]], 2, 3) },
      { status: 200, body: { data: [["2026-11-04", "2"]] } },
    ]);
    expect((await runSnowflakeStatement(ctx, short.deps, CALL, ARGS)).kind).toBe("month_gap");
    const failing = scripted([
      { status: 200, body: result([["2026-11-03", "1"]], 2, 2) },
      { status: 500 },
    ]);
    expect((await runSnowflakeStatement(ctx, failing.deps, CALL, ARGS)).kind).not.toBe("ok");
  });

  test("refusals: 401 is the access gap; 422 names only Snowflake's code; a missing column is a gap", async () => {
    const denied = scripted([{ status: 401, body: { message: "JWT invalid: secret detail" } }]);
    expect(await runSnowflakeStatement(ctx, denied.deps, CALL, ARGS)).toEqual({
      kind: "gap",
      reason: "no access",
    });
    const failed = scripted([
      { status: 422, body: { code: "002003", message: "SQL compilation error: SELECT secret" } },
    ]);
    const r = await runSnowflakeStatement(ctx, failed.deps, CALL, ARGS);
    expect(r).toMatchObject({ kind: "gap", reason: "refused (002003)" });
    expect(JSON.stringify(r)).not.toContain("secret");
    const missing = scripted([
      {
        status: 200,
        body: {
          ...result([["x"]]),
          resultSetMetaData: { numRows: 1, rowType: [{ name: "CHARGE_DAY" }], partitionInfo: [{}] },
        },
      },
    ]);
    expect((await runSnowflakeStatement(ctx, missing.deps, CALL, ARGS)).kind).toBe("month_gap");
  });

  test("429 penalises the limiter and retries; a thrown fetch retries", async () => {
    const busy = scripted([{ status: 429 }]);
    expect(await runSnowflakeStatement(freshCtx(), busy.deps, CALL, ARGS)).toEqual({
      kind: "retry",
    });
    const thrown: SnowflakeDeps = {
      fetch: async () => {
        throw new Error("network");
      },
      sleep: async () => {},
      requestId: () => "r",
    };
    expect(await runSnowflakeStatement(freshCtx(), thrown, CALL, ARGS)).toEqual({ kind: "retry" });
  });
});
