import { expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  testConnectorSyncNoop,
} from "./connector-sync-test-helpers.ts";
import { createDatabricksSyncable } from "./databricks-sync.ts";
import {
  FULL_JOB,
  FULL_RUN,
  MCP_NOOP,
  makeJobsResponse,
  makeRunsResponse,
} from "./testing/databricks-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

describeWithFetchRestore("databricks-sync", () => {
  // ── no-op when token missing ──────────────────────────────────────────────
  testConnectorSyncNoop(
    "no-op when token is missing from vault",
    () => createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP }),
    createStubVault({ "databricks.host": "https://my.databricks.com", "databricks.token": null }),
  );

  // ── no-op when host missing ───────────────────────────────────────────────
  testConnectorSyncNoop(
    "no-op when host is missing from vault",
    () => createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP }),
    createStubVault({ "databricks.host": null, "databricks.token": "dapi-abc" }),
  );

  // ── no-op when both missing ───────────────────────────────────────────────
  testConnectorSyncNoop(
    "no-op when both host and token are missing",
    () => createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP }),
    createStubVault({ "databricks.host": null, "databricks.token": null }),
  );

  // ── host trailing-slash stripping (trimTrailingSlash true branch) ─────────
  test("strips trailing slash from host URL (trimTrailingSlash true branch)", async () => {
    const db = createMemoryIndexDb();
    let capturedUrl = "";
    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      if (typeof input === "string" && capturedUrl === "") {
        capturedUrl = input;
      }
      return new Response(makeRunsResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    // Host with trailing slash — trimTrailingSlash must remove it
    await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "databricks.host": "https://my.databricks.com/",
          "databricks.token": "dapi-abc",
        }),
        "databricks",
      ),
      null,
    );
    // The runs URL must NOT contain double-slash after host
    expect(capturedUrl).toContain("https://my.databricks.com/api/");
    expect(capturedUrl).not.toContain("com//api");
  });

  // ── host without trailing slash (trimTrailingSlash false branch) ──────────
  test("host without trailing slash is kept as-is (trimTrailingSlash false branch)", async () => {
    const db = createMemoryIndexDb();
    let capturedUrl = "";
    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      if (typeof input === "string" && capturedUrl === "") {
        capturedUrl = input;
      }
      return new Response(makeRunsResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = createDatabricksSyncable({ ensureDatabricksMcpRunning: MCP_NOOP });
    await sync.sync(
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
    expect(capturedUrl).toContain("https://my.databricks.com/api/");
  });

  // ── happy path: full job + run, cursor advances ───────────────────────────
  test("indexes a job with a matching run and advances cursor", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([FULL_RUN]), { status: 200 });
      }
      return new Response(makeJobsResponse([FULL_JOB]), { status: 200 });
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
    expect(r.cursor).toContain("nimbus-databricks1:");
    expectServiceItemCount(db, "databricks", 1);
  });

  // ── empty jobs list (extractArray false branch: not an array) ─────────────
  test("returns zero upserts when jobs response has no jobs array (line 50 false branch)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      // Response body has no "jobs" key at all — extractArray returns []
      return new Response(JSON.stringify({ has_more: false }), { status: 200 });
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
    expectServiceItemCount(db, "databricks", 0);
  });

  // ── extractArray: "jobs" key exists but is not an array (line 50 false branch) ──
  test("handles non-array jobs field gracefully (line 50 false branch)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      // "jobs" is an object (not array) — extractArray returns []
      return new Response(JSON.stringify({ jobs: { unexpected: true }, has_more: false }), {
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

    expect(r.itemsUpserted).toBe(0);
  });

  // ── http_error on page 0 → syncPassCursorHttpEmpty ───────────────────────
  test("returns http-empty result on HTTP error during first jobs page", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      return new Response("Service Unavailable", { status: 503 });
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

    // syncPassCursorHttpEmpty: cursor preserved (null → null) but next cursor set
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-databricks1:");
    expectServiceItemCount(db, "databricks", 0);
  });

  // ── parse_error on page 0 → syncPassCursorParseEmpty ──────────────────────
  test("returns parse-empty result when first jobs page has invalid JSON", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([]), { status: 200 });
      }
      // ok=true but unparseable JSON → parse_error
      return new Response("not-valid-json!!!", { status: 200 });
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
    expect(r.cursor).toContain("nimbus-databricks1:");
    expectServiceItemCount(db, "databricks", 0);
  });

  // ── runs fetch HTTP error → empty runsByJobId map ─────────────────────────
  test("proceeds with empty runs map when runs fetch returns HTTP error", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response(makeJobsResponse([FULL_JOB]), { status: 200 });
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

    // Job still indexed even with empty runs
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'databricks' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["latest_run_id"]).toBeNull();
  });

  // ── runs fetch parse error → empty runsByJobId map ────────────────────────
  test("proceeds with empty runs map when runs response is invalid JSON", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response("~~~invalid~~~", { status: 200 });
      }
      return new Response(makeJobsResponse([FULL_JOB]), { status: 200 });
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

  // ── extractArray: "runs" key value is null (not array) → [] ──────────────
  test("extractArray handles null value for runs key (returns [])", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        // "runs" key is null — Array.isArray(null) = false → []
        return new Response(JSON.stringify({ runs: null }), { status: 200 });
      }
      return new Response(makeJobsResponse([FULL_JOB]), { status: 200 });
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

  // ── cursor passed in is non-null (sync still works) ───────────────────────
  test("accepts a non-null incoming cursor and still syncs", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(makeRunsResponse([FULL_RUN]), { status: 200 });
      }
      return new Response(makeJobsResponse([FULL_JOB]), { status: 200 });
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
      "nimbus-databricks1:eyJwYXNzIjoxfQ", // pre-built valid cursor
    );

    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-databricks1:");
  });
});
