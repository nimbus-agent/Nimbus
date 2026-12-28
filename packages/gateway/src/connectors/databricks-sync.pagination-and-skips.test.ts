import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createDatabricksSyncable } from "./databricks-sync.ts";
import {
  FULL_JOB,
  MCP_NOOP,
  makeJobsResponse,
  makeRunsResponse,
} from "./testing/databricks-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

describeWithFetchRestore("databricks-sync", () => {
  // ── non-ok on page > 0 → break (line 160) ─────────────────────────────────
  test("breaks pagination loop on HTTP error mid-stream (line 160 break)", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      callCount += 1;
      if (callCount === 1) {
        // Page 0: valid, signals more pages
        return new Response(
          makeJobsResponse([FULL_JOB], { hasMore: true, nextPageToken: "tok-page-2" }),
          { status: 200 },
        );
      }
      // Page 1: HTTP error → break (line 160), partial results still returned
      return new Response("Internal Server Error", { status: 500 });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "databricks.host": "https://my.databricks.com",
          "databricks.token": "dapi-abc",
        }),
        "databricks",
      ),
      null,
    );

    // Page 0 job was upserted; page 1 error caused break
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-databricks1:");
    expect(callCount).toBe(2);
  });

  // ── pagination: two valid pages (hasMore path) ────────────────────────────
  test("follows pagination across two pages (hasMore=true then false)", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    const JOB_2 = { ...FULL_JOB, job_id: 2, settings: { name: "Job Two" } };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          makeJobsResponse([FULL_JOB], { hasMore: true, nextPageToken: "tok-p2" }),
          { status: 200 },
        );
      }
      // Page 2: hasMore=false → loop exits normally
      return new Response(makeJobsResponse([JOB_2]), { status: 200 });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "databricks.host": "https://my.databricks.com",
          "databricks.token": "dapi-abc",
        }),
        "databricks",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "databricks", 2);
    expect(callCount).toBe(2);
  });

  // ── hasMore=true but empty nextPageToken → stops (line 174) ───────────────
  test("stops pagination when nextPageToken is empty even if hasMore=true", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      callCount += 1;
      // hasMore=true but next_page_token="" → loop breaks
      return new Response(makeJobsResponse([FULL_JOB], { hasMore: true, nextPageToken: "" }), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "databricks.host": "https://my.databricks.com",
          "databricks.token": "dapi-abc",
        }),
        "databricks",
      ),
      null,
    );

    expect(callCount).toBe(1);
    expect(r.itemsUpserted).toBe(1);
  });

  // ── asRecord(outcome.parsed) falls back to {} (line 163) ──────────────────
  // The parsed payload is a JSON array — asRecord returns undefined → {} used
  test("handles non-object (array) top-level jobs response (line 163 fallback)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      // Parsed body is an array — asRecord returns undefined → {} → has_more=false → break
      return new Response(JSON.stringify([{ unexpected: true }]), { status: 200 });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "databricks.host": "https://my.databricks.com",
          "databricks.token": "dapi-abc",
        }),
        "databricks",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(0);
  });

  // ── upsertMapped: mapped === null → skipped — job without job_id ──────────
  test("skips jobs that fail mapping (e.g. missing job_id)", async () => {
    const db = createMemoryIndexDb();

    const invalidJob = { settings: { name: "No ID Job" } }; // no job_id → mapDatabricksJobToItem returns null

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      return new Response(makeJobsResponse([invalidJob, FULL_JOB]), { status: 200 });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "databricks.host": "https://my.databricks.com",
          "databricks.token": "dapi-abc",
        }),
        "databricks",
      ),
      null,
    );

    // Only FULL_JOB was valid; invalidJob was skipped
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "databricks", 1);
  });

  // ── upsertMapped: non-record job → mapDatabricksJobToItem returns null ─────
  test("skips primitive (non-object) entries in the jobs array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      // Mix: primitive (null mapping), valid job
      return new Response(JSON.stringify({ jobs: ["not-a-job", FULL_JOB], has_more: false }), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "databricks.host": "https://my.databricks.com",
          "databricks.token": "dapi-abc",
        }),
        "databricks",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(1);
  });
});
