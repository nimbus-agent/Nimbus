import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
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
  // ── Happy path: no account_id → fetches /accounts/ first ─────────────────
  // Covers: resolveAccounts with accountId null, extractAccountIds, extractData { data: [...] }.
  test("fetches accounts list when account_id is absent, then jobs", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/runs/")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      callCount += 1;
      if (callCount === 1) {
        expect(u).toContain("/api/v2/accounts/");
        return new Response(makeAccountsResponse([makeAccount(100), makeAccount(200)]), {
          status: 200,
        });
      }
      // Subsequent calls are jobs requests for each account
      return new Response(makeJobsResponse([makeJob(5001, `Job for ${u}`)]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": null,
          "dbt.api_base": null,
        }),
        "dbt",
      ),
      null,
    );

    // 2 accounts × 1 job each = 2 jobs
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "dbt", 2);
  });

  // ── extractData: parsed is a plain array (line 66 Array.isArray(parsed) true) ──
  test("handles bare array response for accounts list", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/runs/")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      callCount += 1;
      if (callCount === 1) {
        // Bare array of accounts — extractData will take the Array.isArray(parsed) branch
        return new Response(JSON.stringify([makeAccount(55)]), { status: 200 });
      }
      expect(u).toContain("/api/v2/accounts/55/jobs/");
      return new Response(makeJobsResponse([makeJob(9001, "Bare Array Job")]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": null,
          "dbt.api_base": null,
        }),
        "dbt",
      ),
      null,
    );

    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "dbt", 1);
  });

  // ── extractData: parsed has no usable array → returns [] (line 66 false branch) ──
  // A scalar value that is neither an array nor has a "data" array field.
  test("handles non-array non-record accounts response (zero accounts extracted)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      // Returns a JSON string — extractData: asRecord("nope") = undefined, Array.isArray = false → []
      return new Response(JSON.stringify("nope"), { status: 200 });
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

    // No accounts → no jobs → 0 upserted but cursor advances
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-dbt1:");
  });

  // ── extractAccountIds: non-record element → continue (line 73) ───────────
  test("skips non-object elements in accounts array when extracting account ids", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      callCount += 1;
      if (callCount === 1) {
        // Mix: string (skipped by asRecord), valid account
        return new Response(JSON.stringify({ data: ["not-an-object", makeAccount(77)] }), {
          status: 200,
        });
      }
      return new Response(makeJobsResponse([makeJob(6001, "Skipped Primitive Job")]), {
        status: 200,
      });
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

    expect(r.itemsUpserted).toBe(1);
  });

  // ── extractAccountIds: record without numeric "id" → skipped (line 77) ────
  // Covers the `numberField(row, "id") === undefined` branch.
  test("skips account records missing numeric id", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      callCount += 1;
      if (callCount === 1) {
        // Object with non-numeric id (string) → numberField returns undefined
        return new Response(JSON.stringify({ data: [{ id: "not-a-number" }, makeAccount(88)] }), {
          status: 200,
        });
      }
      return new Response(makeJobsResponse([makeJob(7001, "ID Missing Job")]), { status: 200 });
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

    // Only account 88 extracted, 1 job
    expect(r.itemsUpserted).toBe(1);
  });

  // ── resolveAccounts: http_error → syncPassCursorHttpEmpty ─────────────────
  // Covers: "error" in resolved, resolved.error === "http_error" true branch.
  test("fails the run when the /accounts/ fetch returns an HTTP error", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      return new Response("Internal Server Error", { status: 500 });
    }) as typeof fetch;

    await expect(
      syncable().sync(
        syncTestContext(db, createStubVault({ "dbt.token": "tok", "dbt.account_id": null }), "dbt"),
        null,
      ),
    ).rejects.toThrow("dbt accounts: HTTP 500");

    expectServiceItemCount(db, "dbt", 0);
  });

  // ── resolveAccounts: parse_error → syncPassCursorParseEmpty ───────────────
  // Covers: "error" in resolved, resolved.error === "http_error" false branch.
  test("fails the run when the /accounts/ response is invalid JSON", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      return new Response("not-json-at-all", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }) as typeof fetch;

    await expect(
      syncable().sync(
        syncTestContext(db, createStubVault({ "dbt.token": "tok", "dbt.account_id": null }), "dbt"),
        null,
      ),
    ).rejects.toThrow("dbt accounts: the answer was not JSON");

    expectServiceItemCount(db, "dbt", 0);
  });

  // ── account_id: invalid (non-numeric) string → null accountId ────────────
  // Covers: Number.parseInt result NaN → Number.isFinite false → accountId: null.
  test("treats non-numeric account_id as absent (fetches /accounts/)", async () => {
    const db = createMemoryIndexDb();
    let accountsCallMade = false;

    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/accounts/") && !u.includes("/jobs/")) {
        accountsCallMade = true;
        return new Response(makeAccountsResponse([makeAccount(33)]), { status: 200 });
      }
      return new Response(makeJobsResponse([makeJob(8001, "Fallback Job")]), { status: 200 });
    }) as typeof fetch;

    const r = await syncable().sync(
      syncTestContext(
        db,
        createStubVault({
          "dbt.token": "tok",
          "dbt.account_id": "not-a-number",
        }),
        "dbt",
      ),
      null,
    );

    expect(accountsCallMade).toBe(true);
    expect(r.itemsUpserted).toBe(1);
  });

  // ── Multiple accounts: jobs aggregated ────────────────────────────────────
  test("aggregates upserted counts across multiple accounts", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          makeAccountsResponse([makeAccount(11), makeAccount(22), makeAccount(33)]),
          { status: 200 },
        );
      }
      // Each account gets 2 jobs
      const accOffset = callCount - 2;
      return new Response(
        makeJobsResponse([
          makeJob(accOffset * 100 + 1, `Acc Job A`),
          makeJob(accOffset * 100 + 2, `Acc Job B`),
        ]),
        { status: 200 },
      );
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

    expect(r.itemsUpserted).toBe(6);
    expectServiceItemCount(db, "dbt", 6);
  });
});

test("with account_id set, a refused first jobs page fails the run", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("x", { status: 503 })) as unknown as typeof fetch;
  try {
    const vault = createStubVault({ "dbt.token": "tok", "dbt.account_id": "42" });
    await expect(
      syncable().sync(syncTestContext(createMemoryIndexDb(), vault, "dbt"), null),
    ).rejects.toThrow("dbt jobs: HTTP 503");
  } finally {
    globalThis.fetch = original;
  }
});
