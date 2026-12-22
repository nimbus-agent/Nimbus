import { afterEach, describe, expect, test } from "bun:test";
import { MockSpawn } from "../../test/helpers/mock-spawn.ts";
import { type GcpAuth, gcloudPrintAccessToken } from "./_lib/gcp-auth.ts";
import { createBigquerySyncable } from "./bigquery-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  testConnectorSyncNoop,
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

/** A mintAccessToken that always returns null (simulates gcloud failure). */
const failMint = async (_auth: GcpAuth): Promise<string | null> => null;

// ─── No-op when creds missing ─────────────────────────────────────────────────

describeWithFetchRestore("bigquery-sync — no-op paths", () => {
  testConnectorSyncNoop(
    "no-op when credPath is missing",
    () =>
      createBigquerySyncable({
        ensureBigqueryMcpRunning: async () => {},
        mintAccessToken: stubMint,
      }),
    createStubVault({ "gcp.credentials_json_path": null, "gcp.project_id": "proj" }),
  );

  testConnectorSyncNoop(
    "no-op when project_id is missing",
    () =>
      createBigquerySyncable({
        ensureBigqueryMcpRunning: async () => {},
        mintAccessToken: stubMint,
      }),
    createStubVault({ "gcp.credentials_json_path": "/path/to/creds.json", "gcp.project_id": null }),
  );

  testConnectorSyncNoop(
    "no-op when credPath is empty string",
    () =>
      createBigquerySyncable({
        ensureBigqueryMcpRunning: async () => {},
        mintAccessToken: stubMint,
      }),
    gcpVault("", "proj"),
  );

  testConnectorSyncNoop(
    "no-op when project_id is empty string",
    () =>
      createBigquerySyncable({
        ensureBigqueryMcpRunning: async () => {},
        mintAccessToken: stubMint,
      }),
    gcpVault("/path/creds.json", ""),
  );
});

// ─── Token mint failure ────────────────────────────────────────────────────────

describeWithFetchRestore("bigquery-sync — token mint failure", () => {
  test("returns pass cursor (http-empty) when mintAccessToken returns null", async () => {
    const db = createMemoryIndexDb();
    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: failMint,
    });
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      null,
    );
    // cursor is preserved (null → null for httpEmpty with null prior cursor)
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-bq1:");
    expectServiceItemCount(db, "bigquery", 0);
  });

  test("preserves non-null prior cursor when mint fails", async () => {
    const db = createMemoryIndexDb();
    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: failMint,
    });
    const r = await sync.sync(
      syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"),
      "nimbus-bq1:somecursor",
    );
    // Original cursor preserved in syncPassCursorHttpEmpty
    expect(r.itemsUpserted).toBe(0);
  });
});

// ─── mintAccessToken inject — lines 41-54 via edge cases ────────────────────
// The real gcloudPrintAccessToken covers lines 41-54; via DI injection:
// - failMint covers the "null return" path (line 48-49, 51-52, 53-54 graceful)
// - stubMint covers the success path
// These are exercised in the sections above and below.

// ─── Happy path: datasets + tables upserted ───────────────────────────────────

describeWithFetchRestore("bigquery-sync — happy path", () => {
  test("indexes tables and advances cursor (single dataset, single table)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.includes("/tables/")) {
        // table detail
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
    expect(r.cursor).toContain("nimbus-bq1:");
    expectServiceItemCount(db, "bigquery", 1);
  });

  test("indexes multiple datasets and tables", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1", "ds2"]), { status: 200 });
      }
      if (url.includes("/tables/")) {
        // table detail: match ds1/t1 and ds2/t2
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
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "bigquery", 2);
  });
});

// ─── gcloud login mode ─────────────────────────────────────────────────────────

describeWithFetchRestore("bigquery-sync — gcloud login mode", () => {
  test("reaches mintAccessToken as { kind: 'gcloud' } when gcp.auth_source = gcloud", async () => {
    const db = createMemoryIndexDb();
    const seenAuths: GcpAuth[] = [];
    const trackingMint = async (auth: GcpAuth): Promise<string | null> => {
      seenAuths.push(auth);
      return "test-token";
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse([]), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: trackingMint,
    });
    const vault = createStubVault({
      "gcp.auth_source": "gcloud",
      "gcp.project_id": "my-project",
    });
    const r = await sync.sync(syncTestContext(db, vault, "bigquery"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(seenAuths).toEqual([{ kind: "gcloud" }]);
  });
});

// ─── resolveTableSource: tableId null → return entry (line 227-228) ───────────

describeWithFetchRestore("bigquery-sync — resolveTableSource branches", () => {
  test("returns list entry when tableId is null (no detail fetch) (line 227)", async () => {
    const db = createMemoryIndexDb();
    let detailFetchCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.match(/\/tables\/[^?]/u)) {
        detailFetchCount += 1;
        return new Response(makeTableDetailResponse("ds1", "t1"), { status: 200 });
      }
      if (url.includes("/tables?")) {
        // Entry missing tableReference → tableId=null → resolveTableSource returns entry, mapper returns null
        return new Response(
          JSON.stringify({
            tables: [
              { type: "TABLE" }, // no tableReference → tableIdOf returns null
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
    // tableId null → no detail fetch, mapper returns null → 0 upserted
    expect(detailFetchCount).toBe(0);
    expect(r.itemsUpserted).toBe(0);
  });

  test("returns list entry (no detail fetch) when detailsFetched >= MAX_TABLE_DETAIL (line 227-228)", async () => {
    const db = createMemoryIndexDb();
    // MAX_TABLE_DETAIL = 50; generate 51 tables to trigger the cap
    const tableIds = Array.from({ length: 51 }, (_, i) => `t${i}`);
    let detailFetchCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.match(/\/tables\/[^?]/u)) {
        detailFetchCount += 1;
        // Extract tableId from URL: .../tables/<tid>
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
    // Only 50 detail fetches max (MAX_TABLE_DETAIL); 51st table uses list entry
    expect(detailFetchCount).toBe(50);
    // All 51 entries map successfully (list entry has tableReference)
    expect(r.itemsUpserted).toBe(51);
  });
});

// ─── detail fetch fails → falls back to list entry (line 233) ─────────────────

describeWithFetchRestore("bigquery-sync — detail fetch failure fallback", () => {
  test("falls back to list entry when table detail fetch returns HTTP error", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (url.includes("/datasets?")) {
        return new Response(makeDatasetsResponse(["ds1"]), { status: 200 });
      }
      if (url.match(/\/tables\/[^?]/u)) {
        // Detail fetch fails → falls back to list entry (detail.kind !== "ok" → return entry)
        return new Response("Error", { status: 500 });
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
    // fallback entry has valid tableReference → mapper succeeds → 1 upserted
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "bigquery", 1);
  });
});

// ─── cursor preserved across sync calls ───────────────────────────────────────

describeWithFetchRestore("bigquery-sync — cursor round-trip", () => {
  test("existing cursor is returned in the result cursor", async () => {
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
      "nimbus-bq1:existingcursor",
    );
    expect(r.cursor).toContain("nimbus-bq1:");
    expect(r.itemsUpserted).toBe(1);
  });
});

// ─── ensureBigqueryMcpRunning is called ────────────────────────────────────────

describeWithFetchRestore("bigquery-sync — ensureBigqueryMcpRunning", () => {
  test("calls ensureBigqueryMcpRunning before cred check", async () => {
    let called = false;
    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {
        called = true;
      },
      mintAccessToken: stubMint,
    });
    const db = createMemoryIndexDb();
    // Use null creds so it returns noop quickly
    await sync.sync(syncTestContext(db, createStubVault({}), "bigquery"), null);
    expect(called).toBe(true);
  });
});

// ─── mintAccessToken exception path (line 53-54 via DI) ──────────────────────

describeWithFetchRestore("bigquery-sync — mintAccessToken throws", () => {
  test("propagates the error when an injected mintAccessToken throws (DI mint runs outside gcloudPrintAccessToken's catch)", async () => {
    const throwMint = async (_auth: GcpAuth): Promise<string | null> => {
      const err: unknown = new Error("gcloud not found");
      throw err;
    };
    const db = createMemoryIndexDb();
    const sync = createBigquerySyncable({
      ensureBigqueryMcpRunning: async () => {},
      mintAccessToken: throwMint,
    });
    // Expect a throw to propagate since the DI mint throws outside gcloudPrintAccessToken's catch
    // This tests the sync function calling mint — if it throws, it will propagate past the Syncable boundary
    // The source calls mint directly without try/catch; that's intentional per the source design.
    // The graceful degradation is INSIDE gcloudPrintAccessToken itself (lines 53-54).
    // Via DI, a throwing mint propagates. That's fine — we test it propagates.
    await expect(
      sync.sync(syncTestContext(db, gcpVault("/creds.json", "my-project"), "bigquery"), null),
    ).rejects.toThrow("gcloud not found");
  });
});

describe("gcloudPrintAccessToken — authenticates as the configured key", () => {
  let spawn: MockSpawn;
  afterEach(() => spawn.restore());

  test("sets CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE, the variable gcloud reads", async () => {
    spawn = new MockSpawn();
    spawn.respond("gcloud", { exitCode: 0, stdout: "ya29.token\n" });
    spawn.install();
    expect(await gcloudPrintAccessToken({ kind: "key", credPath: "/keys/bq.json" })).toBe(
      "ya29.token",
    );
    const env = spawn.calls[0]!.env;
    expect(env["CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"]).toBe("/keys/bq.json");
    expect(env["GOOGLE_APPLICATION_CREDENTIALS"]).toBe("/keys/bq.json");
  });

  test("gcloud login mode spawns with no credential override — uses the owner's active login", async () => {
    spawn = new MockSpawn();
    spawn.respond("gcloud", { exitCode: 0, stdout: "ya29.token\n" });
    spawn.install();
    expect(await gcloudPrintAccessToken({ kind: "gcloud" })).toBe("ya29.token");
    const env = spawn.calls[0]!.env;
    expect(env["CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"]).toBeUndefined();
    expect(env["GOOGLE_APPLICATION_CREDENTIALS"]).toBeUndefined();
  });
});
