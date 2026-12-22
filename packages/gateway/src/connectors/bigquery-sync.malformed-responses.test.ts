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
} from "./testing/bigquery-sync.test-helpers.ts";

// ─── HTTP error on datasets (page 0) → http-empty cursor ──────────────────────

describeWithFetchRestore("bigquery-sync — dataset fetch http error", () => {
  test("returns http-empty cursor when datasets page 0 returns HTTP error", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(new Response("Server Error", { status: 500 }))) as unknown as typeof fetch;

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

// ─── Parse error on datasets (page 0) → parse-empty cursor ───────────────────

describeWithFetchRestore("bigquery-sync — dataset fetch parse error", () => {
  test("returns parse-empty cursor when datasets page 0 returns invalid JSON", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(new Response("not-json", { status: 200 }))) as unknown as typeof fetch;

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

// ─── Empty datasets response (no datasets array) ──────────────────────────────

describeWithFetchRestore("bigquery-sync — empty/malformed datasets", () => {
  test("empty datasets list results in zero upserts (line 122 rec=ok, arr not array)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        // datasets key is missing → extractArray returns []
        return new Response(JSON.stringify({ notDatasets: [] }), { status: 200 });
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
    expectServiceItemCount(db, "bigquery", 0);
  });

  test("nextPageToken is non-string field → nextPageToken() returns null (line 113)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        // nextPageToken is a number, not a string → stringField returns undefined → null
        return new Response(JSON.stringify({ datasets: [], nextPageToken: 42 }), { status: 200 });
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
  });

  test("non-object response body → nextPageToken rec=undefined → null (line 112-113)", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        callCount += 1;
        if (callCount === 1) {
          // First call: returns one dataset with a nextPageToken
          return new Response(makeDatasetsResponse(["ds1"], "tok"), { status: 200 });
        }
        // Second call: tables endpoint for ds1 is an array (non-record) → nextPageToken returns null
        return new Response(JSON.stringify([]), { status: 200 });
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
    // ds1 from first page is still processed
    expect(r.cursor).toContain("nimbus-bq1:");
  });
});

// ─── extractArray: non-array value for key (line 125) ─────────────────────────

describeWithFetchRestore("bigquery-sync — extractArray non-array", () => {
  test("treats datasets field as empty when it is not an array (line 125)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        // datasets is a string, not an array → extractArray returns []
        return new Response(JSON.stringify({ datasets: "not-an-array" }), { status: 200 });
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
  });

  test("treats tables field as empty when it is not an array (line 125 tables path)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.includes("/tables")) {
        // tables is a number, not an array → extractArray returns []
        return new Response(JSON.stringify({ tables: 42 }), { status: 200 });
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
  });
});
