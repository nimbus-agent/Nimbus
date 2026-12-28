import { expect, test } from "bun:test";
import { createBigquerySyncable } from "./bigquery-sync.ts";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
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

// ─── datasetIdOf branches (lines 130-138) ─────────────────────────────────────

describeWithFetchRestore("bigquery-sync — datasetIdOf malformed entries", () => {
  test("skips dataset entries that are not objects (line 130 rec=undefined)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        // Mix: primitive (skipped), valid entry
        return new Response(
          JSON.stringify({
            datasets: [
              "not-an-object", // skipped — asRecord returns undefined (line 130)
              { datasetReference: { datasetId: "ds1", projectId: "proj" } },
            ],
          }),
          { status: 200 },
        );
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
    expect(r.itemsUpserted).toBe(1);
  });

  test("skips dataset entries where datasetReference is not an object (line 133-134)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(
          JSON.stringify({
            datasets: [
              { datasetReference: "not-an-object" }, // ref undefined (line 134)
              { datasetReference: { datasetId: "ds1", projectId: "proj" } },
            ],
          }),
          { status: 200 },
        );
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
    expect(r.itemsUpserted).toBe(1);
  });

  test("skips dataset entries where datasetId is missing or empty (line 137-138)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(
          JSON.stringify({
            datasets: [
              { datasetReference: { datasetId: "", projectId: "proj" } }, // empty id
              { datasetReference: { projectId: "proj" } }, // missing id
              { datasetReference: { datasetId: "ds1", projectId: "proj" } }, // valid
            ],
          }),
          { status: 200 },
        );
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
    expect(r.itemsUpserted).toBe(1);
  });
});

// ─── tableIdOf branches (lines 143-151) ───────────────────────────────────────

describeWithFetchRestore("bigquery-sync — tableIdOf malformed entries", () => {
  test("skips table entries that are not objects (line 143 rec=undefined)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.includes("/tables/")) {
        return new Response(makeTableDetailResponse("ds1", "t1"), { status: 200 });
      }
      if (url.includes("/tables?")) {
        return new Response(
          JSON.stringify({
            tables: [
              "not-an-object", // skipped (line 143-144)
              {
                tableReference: { datasetId: "ds1", tableId: "t1", projectId: "proj" },
                type: "TABLE",
              },
            ],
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
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    // Only the valid table is upserted; the primitive is skipped
    // tableId=null → resolveTableSource returns entry, mapBigqueryTableToItem returns null for primitive
    // For valid entry: upserted = 1
    expect(r.itemsUpserted).toBe(1);
  });

  test("skips table entries where tableReference is not an object (line 146-147)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.includes("/tables/")) {
        return new Response(makeTableDetailResponse("ds1", "t1"), { status: 200 });
      }
      if (url.includes("/tables?")) {
        return new Response(
          JSON.stringify({
            tables: [
              { tableReference: "not-an-object" }, // ref undefined (line 147)
              {
                tableReference: { datasetId: "ds1", tableId: "t1", projectId: "proj" },
                type: "TABLE",
              },
            ],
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
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });

  test("skips table entries where tableId is missing or empty (line 150-151)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.includes("/tables/")) {
        return new Response(makeTableDetailResponse("ds1", "t1"), { status: 200 });
      }
      if (url.includes("/tables?")) {
        return new Response(
          JSON.stringify({
            tables: [
              { tableReference: { datasetId: "ds1", tableId: "", projectId: "proj" } }, // empty tableId
              { tableReference: { datasetId: "ds1", projectId: "proj" } }, // missing tableId
              {
                tableReference: { datasetId: "ds1", tableId: "t1", projectId: "proj" },
                type: "TABLE",
              },
            ],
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
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });
});

// ─── upsertTablesPage: mapped === null skipped (line 253) ─────────────────────

describeWithFetchRestore("bigquery-sync — mapped null skipped", () => {
  test("skips tables where mapBigqueryTableToItem returns null (line 253)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.match(/\/tables\/[^?]/u)) {
        // Detail response missing tableReference → mapper returns null
        return new Response(JSON.stringify({ type: "TABLE" }), { status: 200 });
      }
      if (url.includes("/tables?")) {
        return new Response(
          JSON.stringify({
            tables: [
              // Entry with tableId so resolveTableSource tries detail fetch
              {
                tableReference: { datasetId: "ds1", tableId: "t1", projectId: "proj" },
                type: "TABLE",
              },
            ],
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
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    // detail response has no tableReference → mapper returns null → 0 upserted
    expect(r.itemsUpserted).toBe(0);
  });
});
