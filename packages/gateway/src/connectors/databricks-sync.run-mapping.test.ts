import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createDatabricksSyncable } from "./databricks-sync.ts";
import {
  FULL_JOB,
  FULL_RUN,
  MCP_NOOP,
  makeJobsResponse,
} from "./testing/databricks-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

describeWithFetchRestore("databricks-sync", () => {
  // ── extractRunsByJobId: run entry that is not a record (line 65 continue) ──
  test("skips non-object run entries in runs list (line 65 continue)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        // Mix: primitive (skipped) + valid run
        return new Response(JSON.stringify({ runs: ["not-an-object", FULL_RUN] }), { status: 200 });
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

    // Job 1 still gets its run matched; primitive run was skipped
    expect(r.itemsUpserted).toBe(1);
  });

  // ── extractRunsByJobId: run missing job_id (line 69 continue) ─────────────
  test("skips runs missing job_id field (line 69 continue)", async () => {
    const db = createMemoryIndexDb();

    const runWithoutJobId = {
      run_id: 99,
      start_time: 1_700_000_100_000,
      state: { life_cycle_state: "RUNNING", result_state: null },
      cluster_instance: {},
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(JSON.stringify({ runs: [runWithoutJobId] }), { status: 200 });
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

    // Job 1 upserted but without a run match (map is empty)
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'databricks' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["latest_run_id"]).toBeNull();
  });

  // ── extractRunsByJobId: duplicate job_id → second skipped (line 69 map.has branch) ──
  test("only keeps first run per job_id — duplicate job_ids are skipped (line 69 map.has)", async () => {
    const db = createMemoryIndexDb();

    const run2 = { ...FULL_RUN, run_id: 99, start_time: 1_999_999_999_000 };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        // Two runs with same job_id — only first should be kept
        return new Response(JSON.stringify({ runs: [FULL_RUN, run2] }), { status: 200 });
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
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'databricks' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    // First run_id (42) kept, not the duplicate (99)
    expect(meta["latest_run_id"]).toBe(42);
  });

  // ── state/clusterInstance absent (lines 72/73 fallback to {}) ─────────────
  test("handles runs with missing state and cluster_instance fields (lines 72-73 fallback)", async () => {
    const db = createMemoryIndexDb();

    const runNoState = {
      job_id: 1,
      run_id: 55,
      start_time: 1_700_000_500_000,
      run_duration: 3000,
      creator_user_name: "bob@example.com",
      // no "state" or "cluster_instance" fields
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(JSON.stringify({ runs: [runNoState] }), { status: 200 });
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
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'databricks' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["latest_run_cluster_id"]).toBeNull();
    expect(meta["latest_run_status"]).toContain("?");
  });

  // ── duration: run_duration missing → falls back to execution_duration (line 74) ──
  test("falls back to execution_duration when run_duration is absent (line 74)", async () => {
    const db = createMemoryIndexDb();

    const runExecDuration = {
      job_id: 1,
      run_id: 77,
      start_time: 1_700_000_600_000,
      execution_duration: 8888,
      // no run_duration
      state: { life_cycle_state: "TERMINATED", result_state: "SUCCESS" },
      cluster_instance: { cluster_id: "c-xyz" },
      creator_user_name: "carol@example.com",
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(JSON.stringify({ runs: [runExecDuration] }), { status: 200 });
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
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'databricks' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["latest_run_duration_ms"]).toBe(8888);
  });

  // ── strOrNull null branch (line 54): state fields missing → null ──────────
  // (Covered implicitly by runNoState test above, but explicit here for clarity)
  test("strOrNull returns null when field is absent (line 54 null branch)", async () => {
    const db = createMemoryIndexDb();

    const runNoStringFields = {
      job_id: 1,
      run_id: 88,
      state: {
        // life_cycle_state is a number, not a string → stringField returns undefined → strOrNull → null
        life_cycle_state: 123,
        result_state: 456,
      },
      cluster_instance: { cluster_id: 789 },
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(JSON.stringify({ runs: [runNoStringFields] }), { status: 200 });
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
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'databricks' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["latest_run_cluster_id"]).toBeNull();
  });

  // ── numOrNull null branch (line 58): numeric fields missing → null ─────────
  test("numOrNull returns null when field is absent (line 58 null branch)", async () => {
    const db = createMemoryIndexDb();

    const runNoNumbers = {
      job_id: 1,
      // no run_id, no start_time, no run_duration, no execution_duration
      state: { life_cycle_state: "PENDING", result_state: null },
      cluster_instance: {},
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/runs/list")) {
        return new Response(JSON.stringify({ runs: [runNoNumbers] }), { status: 200 });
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
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'databricks' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["latest_run_id"]).toBeNull();
    expect(meta["latest_run_duration_ms"]).toBeNull();
  });
});
