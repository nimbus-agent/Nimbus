import { describe, expect, test } from "bun:test";
import pino from "pino";

import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import {
  type DatabricksCall,
  type DatabricksDeps,
  runDatabricksStatement,
} from "./databricks-sql.ts";

/** A fresh limiter per context, so one test's 429 penalty never delays another request. */
const freshCtx = (): SyncContext =>
  ({
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      databricks_usage: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
  }) as unknown as SyncContext;

const CALL: DatabricksCall = {
  serviceId: "databricks_usage",
  limiter: "databricks_usage",
  noun: "usage",
  gaps: {
    access: "no access",
    failed: (code) => `failed (${code})`,
    http: (status) => `http ${String(status)}`,
  },
};

type Answer = { status: number; body?: unknown };
type Sent = { url: string; method: string; headers: Headers; body: Record<string, unknown> | null };

function scripted(answers: Answer[]) {
  const sent: Sent[] = [];
  const slept: number[] = [];
  let i = 0;
  const deps: DatabricksDeps = {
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
  };
  return { deps, sent, slept };
}

const COLUMNS = [{ name: "USAGE_DATE" }, { name: "dbus" }];
const done = (
  rows: (string | null)[][],
  manifest: Record<string, unknown> = {},
): { status: number; body: unknown } => ({
  status: 200,
  body: {
    statement_id: "01ef-abc",
    status: { state: "SUCCEEDED" },
    manifest: {
      schema: { columns: COLUMNS },
      total_row_count: rows.length,
      total_chunk_count: rows.length === 0 ? 0 : 1,
      ...manifest,
    },
    ...(rows.length === 0 ? {} : { result: { data_array: rows } }),
  },
});
const state = (s: string, extra: Record<string, unknown> = {}) => ({
  status: 200,
  body: { statement_id: "01ef-abc", status: { state: s, ...extra } },
});

const ORIGIN = "https://dbc-1.cloud.databricks.com";
const ARGS = {
  origin: ORIGIN,
  token: "dapi-secret",
  statement: "SELECT 1",
  params: [
    { name: "from_date", value: "2026-11-01" },
    { name: "to_date", value: "2026-11-20" },
  ],
  warehouseId: "0123456789abcdef",
  columns: ["usage_date", "dbus"],
  label: "2026-11",
};
const run = (deps: DatabricksDeps) => runDatabricksStatement(freshCtx(), deps, CALL, ARGS);

describe("runDatabricksStatement", () => {
  test("a finished statement: rows by case-insensitive column; the request is INLINE JSON_ARRAY with DATE parameters", async () => {
    const s = scripted([done([["2026-11-03", "1.5"]])]);
    expect(await run(s.deps)).toEqual({
      kind: "ok",
      rows: [{ usage_date: "2026-11-03", dbus: "1.5" }],
    });
    const post = s.sent[0] as Sent;
    expect(post.url).toBe(`${ORIGIN}/api/2.0/sql/statements`);
    expect(post.method).toBe("POST");
    expect(post.headers.get("authorization")).toBe("Bearer dapi-secret");
    expect(post.body).toEqual({
      statement: "SELECT 1",
      warehouse_id: "0123456789abcdef",
      parameters: [
        { name: "from_date", value: "2026-11-01", type: "DATE" },
        { name: "to_date", value: "2026-11-20", type: "DATE" },
      ],
      wait_timeout: "50s",
      on_wait_timeout: "CONTINUE",
      disposition: "INLINE",
      format: "JSON_ARRAY",
    });
  });

  test("an empty result is ok with no rows", async () => {
    expect(await run(scripted([done([])]).deps)).toEqual({ kind: "ok", rows: [] });
  });

  test("a running statement is polled after a wait; one that never finishes is cancelled, scanned", async () => {
    const s = scripted([state("PENDING"), state("RUNNING"), done([["2026-11-03", "2"]])]);
    expect((await run(s.deps)).kind).toBe("ok");
    expect(s.slept).toEqual([5000, 5000]);
    expect(s.sent[1]?.url).toBe(`${ORIGIN}/api/2.0/sql/statements/01ef-abc`);
    const never = scripted([state("RUNNING")]);
    expect(await run(never.deps)).toMatchObject({ kind: "month_gap", scanned: true });
    expect(never.sent.at(-1)?.url).toBe(`${ORIGIN}/api/2.0/sql/statements/01ef-abc/cancel`);
  });

  test("a warehouse still starting (PENDING) gets its own longer budget; RUNNING keeps 12 polls", async () => {
    const cold = scripted([
      ...Array.from({ length: 40 }, () => state("PENDING")),
      done([["2026-11-03", "1"]]),
    ]);
    expect((await run(cold.deps)).kind).toBe("ok");
    expect(cold.slept).toHaveLength(40);
    const stuck = scripted([state("PENDING")]);
    expect(await run(stuck.deps)).toMatchObject({ kind: "month_gap", scanned: true });
    expect(stuck.slept).toHaveLength(120);
    expect(stuck.sent.at(-1)?.url).toContain("/cancel");
  });

  test("rows with no chunk count (or a zero one) are inconsistent: a gap, never an empty month", async () => {
    const noCounts = scripted([
      {
        status: 200,
        body: {
          statement_id: "01ef-abc",
          status: { state: "SUCCEEDED" },
          manifest: { schema: { columns: COLUMNS } },
          result: { data_array: [["2026-11-03", "1"]] },
        },
      },
    ]);
    expect(await run(noCounts.deps)).toMatchObject({ kind: "month_gap", scanned: true });
    const zero = scripted([
      done([["2026-11-03", "1"]], { total_row_count: 0, total_chunk_count: 0 }),
    ]);
    expect(await run(zero.deps)).toMatchObject({ kind: "month_gap", scanned: true });
  });

  test("an empty result with a chunk count but no data_array is ok when the total is 0", async () => {
    const s = scripted([
      {
        status: 200,
        body: {
          statement_id: "01ef-abc",
          status: { state: "SUCCEEDED" },
          manifest: { schema: { columns: COLUMNS }, total_row_count: 0, total_chunk_count: 1 },
          result: { row_count: 0 },
        },
      },
    ]);
    expect(await run(s.deps)).toEqual({ kind: "ok", rows: [] });
  });

  test("later chunks are read from 1 at the top-level data_array, and the total is checked", async () => {
    const ok = scripted([
      done([["2026-11-03", "1"]], { total_row_count: 2, total_chunk_count: 2 }),
      { status: 200, body: { chunk_index: 1, data_array: [["2026-11-04", "2"]] } },
    ]);
    expect(await run(ok.deps)).toEqual({
      kind: "ok",
      rows: [
        { usage_date: "2026-11-03", dbus: "1" },
        { usage_date: "2026-11-04", dbus: "2" },
      ],
    });
    expect(ok.sent[1]?.url).toBe(`${ORIGIN}/api/2.0/sql/statements/01ef-abc/result/chunks/1`);
    const short = scripted([
      done([["2026-11-03", "1"]], { total_row_count: 3, total_chunk_count: 2 }),
      { status: 200, body: { data_array: [["2026-11-04", "2"]] } },
    ]);
    expect(await run(short.deps)).toMatchObject({ kind: "month_gap", scanned: true });
    const failing = scripted([
      done([["x", "1"]], { total_row_count: 2, total_chunk_count: 2 }),
      { status: 500 },
    ]);
    expect(await run(failing.deps)).toMatchObject({ scanned: true });
  });

  test("a truncated result, a missing data_array with chunks, or too many chunks is a gap, never a partial month", async () => {
    const truncated = scripted([done([["x", "1"]], { truncated: true })]);
    expect(await run(truncated.deps)).toMatchObject({ kind: "month_gap", scanned: true });
    const noData = scripted([
      {
        status: 200,
        body: {
          statement_id: "01ef-abc",
          status: { state: "SUCCEEDED" },
          manifest: { schema: { columns: COLUMNS }, total_row_count: 1, total_chunk_count: 1 },
        },
      },
    ]);
    expect(await run(noData.deps)).toMatchObject({ kind: "month_gap", scanned: true });
    const many = scripted([done([["x", "1"]], { total_row_count: 1, total_chunk_count: 65 })]);
    expect(await run(many.deps)).toMatchObject({ kind: "month_gap", scanned: true });
    const missingColumn = scripted([
      done([["x"]], { schema: { columns: [{ name: "usage_date" }] } }),
    ]);
    expect(await run(missingColumn.deps)).toMatchObject({ kind: "month_gap", scanned: true });
  });

  test("FAILED names only a well-formed error_code; CANCELED its state; never the message", async () => {
    const failed = scripted([
      state("FAILED", {
        error: { error_code: "BAD_REQUEST", message: "SELECT secret FROM system.billing.usage" },
      }),
    ]);
    const r = await run(failed.deps);
    expect(r).toMatchObject({ kind: "gap", reason: "failed (BAD_REQUEST)", scanned: true });
    expect(JSON.stringify(r)).not.toContain("secret");
    const odd = scripted([state("FAILED", { error: { error_code: "bad code; DROP" } })]);
    expect(await run(odd.deps)).toMatchObject({ reason: "failed (FAILED)" });
    expect(await run(scripted([state("CANCELED")]).deps)).toMatchObject({
      reason: "failed (CANCELED)",
    });
  });

  test("HTTP: 401 access; 429 retry; 5xx or a thrown fetch on the POST retries unscanned; 404 a named gap", async () => {
    expect(
      await run(scripted([{ status: 401, body: { message: "token dapi-secret" } }]).deps),
    ).toEqual({
      kind: "gap",
      reason: "no access",
    });
    expect(await run(scripted([{ status: 429 }]).deps)).toEqual({ kind: "retry" });
    expect(await run(scripted([{ status: 503 }]).deps)).toEqual({ kind: "retry" });
    expect(await run(scripted([{ status: 404 }]).deps)).toEqual({
      kind: "gap",
      reason: "http 404",
    });
    const thrown: DatabricksDeps = {
      fetch: async () => {
        throw new Error("network");
      },
      sleep: async () => {},
    };
    expect(await run(thrown)).toEqual({ kind: "retry" });
  });

  test("a statement id outside [A-Za-z0-9-] never reaches a path", async () => {
    const s = scripted([
      { status: 200, body: { statement_id: "../x", status: { state: "RUNNING" } } },
    ]);
    expect(await run(s.deps)).toMatchObject({ scanned: true });
    expect(s.sent).toHaveLength(1);
  });
});
