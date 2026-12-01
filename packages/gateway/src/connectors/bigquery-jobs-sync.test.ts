// The BigQuery jobs sync over the REAL capabilities, store and index; only BigQuery (scripted REST replies) and the
// gcloud token are faked.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import type { NimbusCostBigqueryConfig } from "../config/cost-bigquery-toml.ts";
import { BQ_JOBS_COLUMNS } from "../finops/bigquery-jobs-lines.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  BIGQUERY_JOBS_GAPS,
  bigqueryJobsSql,
  createBigqueryJobsSyncable,
} from "./bigquery-jobs-sync.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.bigquery_jobs;
const TIB = 2 ** 40;
const CFG: NimbusCostBigqueryConfig = {
  projects: ["analytics-prod", "dbt-dev-one"],
  region: "us",
  pricePerTib: 6.25,
  maxBytesBilled: 53_687_091_200,
};

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("gcp.auth_source", "gcloud");
  await vault.set("gcp.project_id", "run-proj");
});
afterEach(() => db.close());

function ctx(): SyncContext {
  upsertSchedulerRegistration(db, "bigquery_jobs", DAY, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "bigquery_jobs"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      bigquery_jobs: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
  } as SyncContext;
}

type Posted = { url: string; body: Record<string, unknown> };
type Answer = (posted: Posted) => { status?: number; rows?: (string | null)[][]; body?: unknown };

/** BigQuery that answers each jobs.query from `answer`, given the posted SQL (it names the listed project). */
function bigquery(answer: Answer) {
  const posted: Posted[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    posted.push({ url, body });
    const a = answer({ url, body });
    if (a.status !== undefined && a.status !== 200) {
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
    }
    // A cell "DAY" is the third day of the posted month (`@from`), so every month gets its own rows.
    const params = (body["queryParameters"] ?? []) as {
      name: string;
      parameterValue: { value: string };
    }[];
    const from = params.find((q) => q.name === "from")?.parameterValue.value ?? "";
    const rows = (a.rows ?? []).map((r) =>
      r.map((v) => (v === "DAY" ? `${from.slice(0, 7)}-03` : v)),
    );
    return new Response(
      JSON.stringify({
        jobComplete: true,
        jobReference: { projectId: "run-proj", jobId: `j${String(posted.length)}`, location: "US" },
        schema: { fields: BQ_JOBS_COLUMNS.map((name) => ({ name })) },
        totalRows: String(rows.length),
        rows: rows.map((r) => ({ f: r.map((v) => ({ v })) })),
      }),
      { status: 200 },
    );
  }) as unknown as typeof import("./same-origin-fetch.ts").fetchSameOriginOnly;
  return { fetch, posted };
}

const sqlOf = (p: Posted) => String(p.body["query"]);

function run(
  b: ReturnType<typeof bigquery>,
  cfg: NimbusCostBigqueryConfig | null = CFG,
  cursor: string | null = null,
) {
  return createBigqueryJobsSyncable({
    bigquery: () => cfg,
    now: () => NOW,
    fetch: b.fetch,
    mintAccessToken: async () => "tok",
  }).sync(ctx(), cursor);
}

describe("bigqueryJobsSql", () => {
  const sql = bigqueryJobsSql("analytics-prod", "europe-west2");
  test("reads the project's regional JOBS view over the month, typed as timestamps", () => {
    expect(sql).toContain("FROM `analytics-prod`.`region-europe-west2`.INFORMATION_SCHEMA.JOBS");
    expect(sql).toContain("creation_time >= TIMESTAMP(@from) AND creation_time < TIMESTAMP(@to)");
  });
  test("finished query jobs only, a script's parent never (its children carry the bytes)", () => {
    expect(sql).toContain("job_type = 'QUERY' AND state = 'DONE'");
    expect(sql).toContain("(statement_type IS NULL OR statement_type != 'SCRIPT')");
  });
  test("scalars first in a CTE named jobs (not the reserved rows), then GROUP BY over plain columns", () => {
    expect(sql).toStartWith("WITH jobs AS (");
    expect(sql).not.toMatch(/\bWITH rows\b/i);
    expect(sql.slice(sql.indexOf("GROUP BY"))).not.toContain("SELECT");
    expect(sql).toContain("LIMIT 1");
    expect(sql).toContain("NULLIF((SELECT l.value FROM UNNEST(IFNULL(labels, []))");
  });
  test("the attribution order: dbt model, Airflow task, dbt run, user, none", () => {
    const at = (s: string) => sql.indexOf(s);
    expect(at("CONCAT('dbt:', dbt_node)")).toBeLessThan(
      at("CONCAT('airflow:', af_dag, '/', af_task)"),
    );
    expect(at("CONCAT('airflow:'")).toBeLessThan(at("CONCAT('dbt-run:', dbt_run)"));
    expect(at("CONCAT('dbt-run:'")).toBeLessThan(at("CONCAT('user:', user_key)"));
    expect(sql).toContain("ELSE 'none'");
  });
});

describe("the bigquery_jobs sync", () => {
  test("one query per (project, month) in gcp.project_id, located in the region; months written whole", async () => {
    const b = bigquery((p) =>
      sqlOf(p).includes("`analytics-prod`")
        ? {
            rows: [
              ["DAY", "dbt:model.shop.orders", "dbt", "on_demand", String(2 * TIB), "0"],
              ["DAY", "user:ana@example.test", "user", "on_demand", String(TIB), "0"],
            ],
          }
        : { rows: [] },
    );
    await run(b);
    expect(b.posted.every((p) => p.url.endsWith("/projects/run-proj/queries"))).toBe(true);
    expect(b.posted.every((p) => p.body["location"] === "us")).toBe(true);
    const lines = readCostLines(db, {
      fromDay: "2026-11-01",
      toDay: "2026-11-30",
      sources: ["bigquery_jobs"],
    });
    expect(lines.map((l) => [l.tags["attribution"], l.consumedQuantity, l.priced])).toEqual([
      ["dbt:model.shop.orders", 2, false],
      ["user:ana@example.test", 1, false],
    ]);
    expect(lines.every((l) => l.billedCost === 0)).toBe(true);
  });

  test("a 403 on one project is that project's gap; the next project still syncs", async () => {
    const b = bigquery((p) =>
      sqlOf(p).includes("`analytics-prod`")
        ? { status: 403, body: { error: { message: "denied" } } }
        : {
            rows: [["DAY", "user:bo@example.test", "user", "on_demand", String(TIB), "0"]],
          },
    );
    const r = await run(b);
    const cur = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(cur.gaps["analytics-prod"]).toBe(BIGQUERY_JOBS_GAPS.access);
    expect(cur.gaps["dbt-dev-one"]).toBeUndefined();
    const lines = readCostLines(db, {
      fromDay: "2026-11-01",
      toDay: "2026-11-30",
      sources: ["bigquery_jobs"],
    });
    expect(lines.map((l) => l.billingAccountId)).toEqual(["dbt-dev-one"]);
  });

  test("a month with an unreadable row is not written, and its scan backs off per project", async () => {
    const b = bigquery(() => ({
      rows: [
        ["DAY", "dbt:x", "dbt", "on_demand", String(TIB), "0"],
        ["DAY", "x", "notebook", "on_demand", "1", "0"],
      ],
    }));
    const r = await run(b, { ...CFG, projects: ["analytics-prod"] });
    expect(
      readCostLines(db, { fromDay: "2026-11-01", toDay: "2026-11-30", sources: ["bigquery_jobs"] }),
    ).toEqual([]);
    const cur = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(Object.keys(cur.failedScan ?? {})).toEqual(["analytics-prod"]);
  });

  test("a failed scan is not rescanned the same day: no request, the back-off reason instead", async () => {
    const bad = bigquery(() => ({ rows: [["DAY", "x", "notebook", "on_demand", "1", "0"]] }));
    const first = await run(bad, { ...CFG, projects: ["analytics-prod"] });
    const again = bigquery(() => ({ rows: [] }));
    const second = await run(again, { ...CFG, projects: ["analytics-prod"] }, first.cursor);
    expect(again.posted).toEqual([]);
    expect(decodeCostSyncCursor(PREFIX, second.cursor).gaps["analytics-prod"]).toContain(
      "the next billed scan runs on",
    );
  });

  test("a project removed from the list leaves nothing in the cursor", async () => {
    await vault.delete("gcp.project_id");
    const b = bigquery(() => ({ rows: [] }));
    const first = await run(b);
    const second = await run(b, { ...CFG, projects: ["dbt-dev-one"] }, first.cursor);
    expect(Object.keys(decodeCostSyncCursor(PREFIX, second.cursor).gaps)).toEqual(["dbt-dev-one"]);
  });

  test("no projects (or a refused cost config): no request and no gap", async () => {
    for (const cfg of [{ ...CFG, projects: [] }, null]) {
      const b = bigquery(() => ({ rows: [] }));
      const r = await run(b, cfg);
      expect(b.posted).toEqual([]);
      expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps).toEqual({});
    }
  });

  test("no gcp.project_id is a stated gap for every listed project", async () => {
    await vault.delete("gcp.project_id");
    const b = bigquery(() => ({ rows: [] }));
    const r = await run(b);
    expect(b.posted).toEqual([]);
    expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps).toEqual({
      "analytics-prod": BIGQUERY_JOBS_GAPS.noProject,
      "dbt-dev-one": BIGQUERY_JOBS_GAPS.noProject,
    });
  });
});
