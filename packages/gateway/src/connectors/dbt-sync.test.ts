import { expect, test } from "bun:test";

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
  makeAccount,
  makeAccountsResponse,
  makeJob,
  makeJobsResponse,
  syncable,
} from "./testing/dbt-sync.test-helpers.ts";

// ─── Test suite ───────────────────────────────────────────────────────────────

describeWithFetchRestore("dbt-sync", () => {
  // ── No-op: token missing ──────────────────────────────────────────────────
  testConnectorSyncNoop(
    "no-op when token is missing",
    syncable,
    createStubVault({ "dbt.token": null }),
  );

  // ── No-op: token is empty string (trim → "") ──────────────────────────────
  testConnectorSyncNoop(
    "no-op when token trims to empty string",
    syncable,
    createStubVault({ "dbt.token": "   " }),
  );

  // ── Happy path: account_id configured (bypasses /accounts/ fetch) ─────────
  // Covers: loadCreds success, resolveAccounts creds.accountId !== null branch,
  // syncAccountJobs, upsertMapped, syncPassCursorSuccess.
  test("indexes jobs when account_id is configured (no /accounts/ fetch)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/runs/")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      // Only the jobs endpoint (and the runs listing of the test pass) should be called
      expect(u).toContain("/api/v2/accounts/42/jobs/");
      return new Response(makeJobsResponse([makeJob(1001, "My Job")]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": "42",
          "dbt.api_base": null,
        }),
        "dbt",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-dbt1:");
    expectServiceItemCount(db, "dbt", 1);
  });

  // ── Happy path: api_base with trailing slash (trimTrailingSlash true branch) ──
  test("trims trailing slash from custom api_base", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/runs/")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      // Must NOT have double slash before /api/v2
      expect(u).not.toContain("//api/v2");
      expect(u).toContain("https://custom.dbt.example/api/v2/accounts/7/jobs/");
      return new Response(makeJobsResponse([makeJob(2001, "Trimmed Job")]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": "7",
          "dbt.api_base": "https://custom.dbt.example/", // trailing slash
        }),
        "dbt",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(1);
  });

  // ── Happy path: api_base without trailing slash (trimTrailingSlash false branch) ──
  test("accepts api_base without trailing slash unchanged", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/runs/")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      expect(u).toContain("https://nodeslash.dbt.example/api/v2/accounts/8/jobs/");
      return new Response(makeJobsResponse([makeJob(3001, "No Slash Job")]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": "8",
          "dbt.api_base": "https://nodeslash.dbt.example", // no trailing slash
        }),
        "dbt",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(1);
  });

  // ── upsertMapped: mapped === null → skipped ──────────────────────────────
  // mapDbtJobToItem returns null when the raw item has no numeric "id".
  test("skips job items that fail mapping (no numeric id)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      return new Response(
        makeJobsResponse([
          { name: "No ID Job" }, // missing numeric id → mapDbtJobToItem returns null
          makeJob(4001, "Valid Job"),
        ]),
        { status: 200 },
      );
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": "42",
        }),
        "dbt",
      ),
      null,
    );

    // Only the valid job is upserted
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "dbt", 1);
  });

  // ── upsertMapped: non-record job item → mapped null (asRecord branch) ─────
  test("skips non-object job entries in data array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      return new Response(makeJobsResponse(["not-an-object", makeJob(4002, "After Primitive")]), {
        status: 200,
      });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": "42",
        }),
        "dbt",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "dbt", 1);
  });

  // ── Jobs fetch HTTP error → warns and breaks the page loop ───────────────
  // Covers: outcome.kind !== "ok" break inside syncAccountJobs.
  test("breaks jobs page loop on HTTP error, returns partial upserts", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      callCount += 1;
      if (callCount === 1) {
        // accounts
        return new Response(makeAccountsResponse([makeAccount(10)]), { status: 200 });
      }
      // jobs HTTP error
      return new Response("Service Unavailable", { status: 503 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": null,
        }),
        "dbt",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-dbt1:");
  });

  // ── Pagination: full page → fetches next page, partial page → stops ───────
  // Covers: jobs.length < PAGE_SIZE break (false on first page, true on second).
  test("paginates jobs until a partial page is returned", async () => {
    const db = createMemoryIndexDb();
    const PAGE_SIZE = 100;
    let callCount = 0;

    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      callCount += 1;
      if (callCount === 1) {
        // accounts
        return new Response(makeAccountsResponse([makeAccount(20)]), { status: 200 });
      }
      // Detect page by offset parameter
      const url = new URL(u);
      const offset = Number(url.searchParams.get("offset") ?? "0");
      if (offset === 0) {
        // Full page — return exactly PAGE_SIZE jobs
        const jobs = Array.from({ length: PAGE_SIZE }, (_, i) => makeJob(i + 1, `Job ${i + 1}`));
        return new Response(makeJobsResponse(jobs), { status: 200 });
      }
      // Partial page — return fewer than PAGE_SIZE jobs → loop breaks
      return new Response(makeJobsResponse([makeJob(999, "Last Job")]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": null,
        }),
        "dbt",
      ),
      null,
    );

    // 100 (full page) + 1 (partial page) = 101
    expect(r.itemsUpserted).toBe(101);
    expectServiceItemCount(db, "dbt", 101);
  });

  // ── Empty jobs response → 0 upserted, cursor advances ────────────────────
  test("returns 0 upserted when jobs data array is empty", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      return new Response(makeJobsResponse([]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": "42",
        }),
        "dbt",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-dbt1:");
    expectServiceItemCount(db, "dbt", 0);
  });
});
