import { expect, test } from "bun:test";
import { createBigquerySyncable } from "./bigquery-sync.ts";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import {
  gcpVault,
  makeDatasetsResponse,
  makeTableDetailResponse,
  makeTablesResponse,
  stubMint,
  unlimitedSyncTestContext,
} from "./testing/bigquery-sync.test-helpers.ts";

// ─── Pagination: datasets multi-page (nextPageToken) ──────────────────────────

describeWithFetchRestore("bigquery-sync — dataset pagination", () => {
  test("fetches next dataset page when nextPageToken present (line 100-101 branch)", async () => {
    const db = createMemoryIndexDb();
    let datasetCallCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        datasetCallCount += 1;
        if (datasetCallCount === 1) {
          // first page returns nextPageToken
          return new Response(makeDatasetsResponse(["ds1"], "page2token"), { status: 200 });
        }
        // second page — no more pages
        return new Response(makeDatasetsResponse(["ds2"]), { status: 200 });
      }
      if (url.includes("/tables/")) {
        if (url.includes("/ds1/")) {
          return new Response(makeTableDetailResponse("ds1", "t1"), { status: 200 });
        }
        return new Response(makeTableDetailResponse("ds2", "t2"), { status: 200 });
      }
      if (url.includes("/ds1/tables?")) {
        return new Response(makeTablesResponse(["t1"], "ds1"), { status: 200 });
      }
      if (url.includes("/ds2/tables?")) {
        return new Response(makeTablesResponse(["t2"], "ds2"), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: stubMint,
    });
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    expect(datasetCallCount).toBe(2);
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "bigquery", 2);
  });

  test("error on page 1+ of datasets breaks gracefully (line 186-189)", async () => {
    const db = createMemoryIndexDb();
    let datasetCallCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        datasetCallCount += 1;
        if (datasetCallCount === 1) {
          return new Response(makeDatasetsResponse(["ds1"], "page2token"), { status: 200 });
        }
        // second page fails
        return new Response("Error", { status: 500 });
      }
      if (url.includes("/tables/")) {
        return new Response(makeTableDetailResponse("ds1", "t1"), { status: 200 });
      }
      if (url.includes("/tables?")) {
        return new Response(makeTablesResponse(["t1"], "ds1"), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: stubMint,
    });
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    // ds1 was collected before page 2 error, so 1 table upserted
    expect(datasetCallCount).toBe(2);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-bq1:");
  });
});

// ─── Tables pagination ─────────────────────────────────────────────────────────

describeWithFetchRestore("bigquery-sync — tables pagination", () => {
  test("fetches next tables page when nextPageToken present (line 277-278 branch)", async () => {
    const db = createMemoryIndexDb();
    let tableListCallCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.includes("/tables/")) {
        // detail fetches — cover up to MAX_TABLE_DETAIL
        if (url.includes("/t1")) {
          return new Response(makeTableDetailResponse("ds1", "t1"), { status: 200 });
        }
        return new Response(makeTableDetailResponse("ds1", "t2"), { status: 200 });
      }
      if (url.includes("/tables?")) {
        tableListCallCount += 1;
        if (tableListCallCount === 1) {
          return new Response(makeTablesResponse(["t1"], "ds1", "tablenexttoken"), {
            status: 200,
          });
        }
        return new Response(makeTablesResponse(["t2"], "ds1"), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: stubMint,
    });
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    expect(tableListCallCount).toBe(2);
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "bigquery", 2);
  });

  test("tables HTTP error breaks walkDataset loop gracefully (line 273)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      // tables endpoint always fails
      if (url.includes("/tables")) {
        return new Response("Error", { status: 500 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: stubMint,
    });
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-bq1:");
    expectServiceItemCount(db, "bigquery", 0);
  });
});

// ─── collectDatasetPage cap at MAX_DATASETS (line 163-164) ───────────────────

describeWithFetchRestore("bigquery-sync — dataset cap", () => {
  test("stops collecting dataset ids at MAX_DATASETS=100 cap (line 163)", async () => {
    const db = createMemoryIndexDb();
    // 101 entries in one page — collectDatasetPage stops at 100, then while-loop exits
    const dsIds = Array.from({ length: 101 }, (_, i) => `ds${i}`);
    let tablesCallCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(dsIds), { status: 200 });
      }
      // all tables endpoints: return empty tables (no detail calls)
      if (url.includes("/tables")) {
        tablesCallCount += 1;
        return new Response(JSON.stringify({ tables: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: stubMint,
    });
    // Use high-burst rate limiter so 100 datasets × 1 tables call doesn't hit token waits
    const r = await sync.sync(
      unlimitedSyncTestContext(db, gcpVault("/creds.json", "my-project")),
      null,
    );
    // Exactly 100 datasets collected (cap enforced); 100 tables-list calls, each empty
    expect(tablesCallCount).toBe(100);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-bq1:");
  });
});

// ─── upsertTablesPage: seen >= MAX_TABLES_PER_DATASET cap (line 247-248) ─────

describeWithFetchRestore("bigquery-sync — table cap per dataset", () => {
  test("stops at MAX_TABLES_PER_DATASET=500 cap per dataset (line 247)", async () => {
    const db = createMemoryIndexDb();
    // Generate 501 tables — should stop at 500
    const tableIds = Array.from({ length: 501 }, (_, i) => `t${i}`);

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.match(/\/tables\/[^?]/u)) {
        const parts = url.split("/");
        const tid = parts[parts.length - 1] ?? "tx";
        return new Response(makeTableDetailResponse("ds1", tid), { status: 200 });
      }
      if (url.includes("/tables?")) {
        return new Response(
          JSON.stringify({
            tables: tableIds.map((id) => ({
              tableReference: { datasetId: "ds1", tableId: id, projectId: "proj" },
              type: "TABLE",
            })),
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: stubMint,
    });
    // Use high-burst rate limiter: 1 datasets + 1 tables-list + 50 detail = 52 fetch calls
    const r = await sync.sync(
      unlimitedSyncTestContext(db, gcpVault("/creds.json", "my-project")),
      null,
    );
    // Max 500 tables upserted (501st is past the cap)
    expect(r.itemsUpserted).toBe(500);
    expectServiceItemCount(db, "bigquery", 500);
  });
});
