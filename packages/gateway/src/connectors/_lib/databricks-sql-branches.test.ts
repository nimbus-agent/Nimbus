// The Databricks statement client's edge branches: unreadable bodies, odd manifests, later-chunk and poll failures.
import { describe, expect, test } from "bun:test";
import pino from "pino";

import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import {
  type DatabricksCall,
  type DatabricksDeps,
  runDatabricksStatement,
} from "./databricks-sql.ts";

type Penalty = { provider: string; ms: number };

/** A fresh limiter per context, so one test's 429 penalty never delays another request; penalties are recorded. */
function freshCtx(): { ctx: SyncContext; penalties: Penalty[] } {
  const penalties: Penalty[] = [];
  const rateLimiter = new ProviderRateLimiter({
    databricks_usage: { requestsPerMinute: 100000, burstSize: 1000 },
  });
  const ctx = {
    logger: pino({ level: "silent" }),
    rateLimiter: {
      acquire: (p: Parameters<ProviderRateLimiter["acquire"]>[0]) => rateLimiter.acquire(p),
      penalise: (provider: string, ms: number) => {
        penalties.push({ provider, ms });
      },
    },
  } as unknown as SyncContext;
  return { ctx, penalties };
}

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

const ARGS = {
  origin: "https://dbc-1.cloud.databricks.com",
  token: "dapi-secret",
  statement: "SELECT 1",
  params: [{ name: "from_date", value: "2026-11-01" }],
  warehouseId: "0123456789abcdef",
  columns: ["usage_date", "dbus"],
  label: "2026-11",
};

/** Each request answered by the next factory (the last repeats); a factory may throw. */
function scripted(answers: (() => Response)[]) {
  const urls: string[] = [];
  let i = 0;
  const deps: DatabricksDeps = {
    fetch: async (url) => {
      urls.push(url);
      const a = answers[Math.min(i, answers.length - 1)] as () => Response;
      i += 1;
      return a();
    },
    sleep: async () => {},
  };
  return { deps, urls };
}

const json =
  (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  (): Response =>
    new Response(JSON.stringify(body), { status, headers });

const COLUMNS = [{ name: "usage_date" }, { name: "dbus" }];
const succeeded = (manifest: Record<string, unknown>, result?: unknown) =>
  json({
    statement_id: "01ef-abc",
    status: { state: "SUCCEEDED" },
    manifest: { schema: { columns: COLUMNS }, ...manifest },
    ...(result === undefined ? {} : { result }),
  });
const state = (s: unknown) => json({ statement_id: "01ef-abc", status: { state: s } });

const run = async (deps: DatabricksDeps) => {
  const { ctx, penalties } = freshCtx();
  return { r: await runDatabricksStatement(ctx, deps, CALL, ARGS), penalties };
};

const UNREADABLE = {
  kind: "month_gap" as const,
  reason:
    "Databricks returned usage rows that could not be read; the 2026-11 month was not updated",
  scanned: true,
};

describe("runDatabricksStatement: bodies", () => {
  test("a non-JSON, array or stateless body is a scanned retry, never a read", async () => {
    for (const make of [
      () => new Response("<html>", { status: 200 }),
      json([1, 2]),
      json({ statement_id: "01ef-abc" }),
      state(7),
    ]) {
      expect((await run(scripted([make]).deps)).r).toEqual({ kind: "retry", scanned: true });
    }
  });

  test("a non-Error throw from fetch is a retry", async () => {
    const deps: DatabricksDeps = {
      fetch: async () => {
        throw "offline";
      },
      sleep: async () => {},
    };
    expect((await run(deps)).r).toEqual({ kind: "retry" });
  });

  test("429 honours a positive Retry-After and falls back to 60 s for a bad one", async () => {
    for (const [header, ms] of [
      ["7", 7000],
      ["soon", 60_000],
      ["0", 60_000],
      [undefined, 60_000],
    ] as const) {
      const headers: Record<string, string> = header === undefined ? {} : { "retry-after": header };
      const { r, penalties } = await run(scripted([json({}, 429, headers)]).deps);
      expect(r).toEqual({ kind: "retry" });
      expect(penalties).toEqual([{ provider: "databricks_usage", ms }]);
    }
  });
});

describe("runDatabricksStatement: a SUCCEEDED result", () => {
  test("a bad row or chunk count, or columns that are not a list of named records, is unreadable or a gap", async () => {
    expect((await run(scripted([succeeded({ total_row_count: -1 })]).deps)).r).toEqual(UNREADABLE);
    expect((await run(scripted([succeeded({ total_chunk_count: 1.5 })]).deps)).r).toEqual(
      UNREADABLE,
    );
    const noColumns = json({
      statement_id: "01ef-abc",
      status: { state: "SUCCEEDED" },
      manifest: { schema: { columns: "usage_date,dbus" } },
    });
    expect((await run(scripted([noColumns]).deps)).r).toMatchObject({
      kind: "month_gap",
      scanned: true,
    });
    const oddColumn = json({
      statement_id: "01ef-abc",
      status: { state: "SUCCEEDED" },
      manifest: { schema: { columns: [...COLUMNS, 5, { name: 6 }] } },
    });
    // The extra unnamed columns are ignored; no rows were promised.
    expect((await run(scripted([oddColumn]).deps)).r).toEqual({ kind: "ok", rows: [] });
  });

  test("a row that is not a list, has the wrong width or a non-string cell is unreadable", async () => {
    for (const row of [{ a: 1 }, ["2026-11-03"], ["2026-11-03", 2]]) {
      const s = scripted([
        succeeded({ total_row_count: 1, total_chunk_count: 1 }, { data_array: [row] }),
      ]);
      expect((await run(s.deps)).r).toEqual(UNREADABLE);
    }
    const ok = scripted([
      succeeded(
        { total_row_count: 1, total_chunk_count: 1 },
        { data_array: [["2026-11-03", null]] },
      ),
    ]);
    expect((await run(ok.deps)).r).toEqual({
      kind: "ok",
      rows: [{ usage_date: "2026-11-03", dbus: null }],
    });
  });

  test("a later chunk: a bad id, a thrown fetch, a non-200 or a missing data_array is scanned", async () => {
    const two = (id: unknown) =>
      json({
        statement_id: id,
        status: { state: "SUCCEEDED" },
        manifest: { schema: { columns: COLUMNS }, total_row_count: 2, total_chunk_count: 2 },
        result: { data_array: [["2026-11-03", "1"]] },
      });
    const badId = scripted([two("../x")]);
    expect((await run(badId.deps)).r).toEqual(UNREADABLE);
    expect(badId.urls).toHaveLength(1);

    const thrown = scripted([
      two("01ef-abc"),
      () => {
        throw new Error("reset");
      },
    ]);
    expect((await run(thrown.deps)).r).toEqual({ kind: "retry", scanned: true });

    const refused = scripted([two("01ef-abc"), json({}, 403)]);
    expect((await run(refused.deps)).r).toEqual({
      kind: "gap",
      reason: "no access",
      scanned: true,
    });

    const empty = scripted([two("01ef-abc"), json({ next_chunk_index: 2 })]);
    expect((await run(empty.deps)).r).toEqual(UNREADABLE);
    expect(empty.urls[1]).toBe(`${ARGS.origin}/api/2.0/sql/statements/01ef-abc/result/chunks/1`);
  });
});

describe("runDatabricksStatement: polling", () => {
  test("a poll that throws is a scanned retry; a non-200 poll is a scanned HTTP outcome", async () => {
    const thrown = scripted([
      state("RUNNING"),
      () => {
        throw new Error("reset");
      },
    ]);
    expect((await run(thrown.deps)).r).toEqual({ kind: "retry", scanned: true });

    const gone = scripted([state("PENDING"), json({}, 404)]);
    expect((await run(gone.deps)).r).toEqual({ kind: "gap", reason: "http 404", scanned: true });

    const busy = scripted([state("RUNNING"), json({}, 502)]);
    expect((await run(busy.deps)).r).toEqual({ kind: "retry", scanned: true });
  });

  test("a poll that reaches SUCCEEDED or FAILED ends the wait", async () => {
    const ok = scripted([state("PENDING"), state("RUNNING"), succeeded({})]);
    expect((await run(ok.deps)).r).toEqual({ kind: "ok", rows: [] });
    expect(ok.urls).toHaveLength(3);

    const failed = scripted([
      state("RUNNING"),
      json({
        statement_id: "01ef-abc",
        status: { state: "CLOSED", error: { error_code: "bad code!" } },
      }),
    ]);
    expect((await run(failed.deps)).r).toEqual({
      kind: "gap",
      reason: "failed (CLOSED)",
      scanned: true,
    });
  });
});
