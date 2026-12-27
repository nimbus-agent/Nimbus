import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  describeSonarSyncWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import {
  FULL_ISSUE,
  makeComponentsResponse,
  makeIssuesResponse,
  makeSyncable,
  VAULT_WITH_TOKEN,
} from "./testing/sonarqube-sync.test-helpers.ts";

describeSonarSyncWithFetchRestore("sonarqube-sync", () => {
  // ─── extractTotal: paging field is not a record → total = 0 (lines 69-72) ─
  test("extracts total=0 when paging field is not a record", async () => {
    const db = createMemoryIndexDb();

    // Build exactly 100 issues (PAGE_SIZE) so pagination check triggers
    const hundredIssues = Array.from({ length: 100 }, (_, i) => ({
      ...FULL_ISSUE,
      key: `AXZ-${String(i).padStart(3, "0")}`,
    }));

    let callCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      callCount += 1;
      // paging is a primitive → asRecord returns undefined → total = 0
      // issues.length (100) is NOT < PAGE_SIZE (100), but page*PAGE_SIZE(100) >= total(0) → break
      return new Response(
        JSON.stringify({
          issues: hundredIssues,
          paging: "not-a-record",
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    // Should stop after one page since total=0 and page*PAGE_SIZE(100) >= 0
    expect(callCount).toBe(1);
    expect(r.itemsUpserted).toBe(100);
  });

  // ─── extractTotal: total is not a number → 0 (line 72 false branch) ──────
  test("extracts total=0 when paging.total is not a number", async () => {
    const db = createMemoryIndexDb();

    const hundredIssues = Array.from({ length: 100 }, (_, i) => ({
      ...FULL_ISSUE,
      key: `BXZ-${String(i).padStart(3, "0")}`,
    }));

    let callCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      callCount += 1;
      return new Response(
        JSON.stringify({
          issues: hundredIssues,
          paging: { total: "not-a-number", pageIndex: 1, pageSize: 100 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(callCount).toBe(1);
    expect(r.itemsUpserted).toBe(100);
  });

  // ─── pagination: issues.length < PAGE_SIZE → break after first page ──────
  test("stops pagination when issues page is less than PAGE_SIZE", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      callCount += 1;
      // Fewer than 100 issues → break condition: issues.length < PAGE_SIZE
      return new Response(makeIssuesResponse([FULL_ISSUE], 500), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(callCount).toBe(1);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── pagination: multiple pages until total exhausted ────────────────────
  test("fetches multiple pages for a project until total is exhausted", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    // 2 pages: page1 = 100 issues, total = 150; page2 = 50 issues < PAGE_SIZE → break
    const page1Issues = Array.from({ length: 100 }, (_, i) => ({
      ...FULL_ISSUE,
      key: `P1-${String(i).padStart(3, "0")}`,
    }));
    const page2Issues = Array.from({ length: 50 }, (_, i) => ({
      ...FULL_ISSUE,
      key: `P2-${String(i).padStart(3, "0")}`,
    }));

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ issues: page1Issues, paging: { total: 150 } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ issues: page2Issues, paging: { total: 150 } }), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(callCount).toBe(2);
    expect(r.itemsUpserted).toBe(150);
    expectServiceItemCount(db, "sonarqube", 150);
  });

  // ─── pagination: page * PAGE_SIZE >= total → break (line 128 right branch) ─
  test("stops pagination when page * PAGE_SIZE reaches total", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    // 100 issues, total = 100 → page(1)*PAGE_SIZE(100) >= 100 → break after page 1
    const exactIssues = Array.from({ length: 100 }, (_, i) => ({
      ...FULL_ISSUE,
      key: `EX-${String(i).padStart(3, "0")}`,
    }));

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      callCount += 1;
      return new Response(JSON.stringify({ issues: exactIssues, paging: { total: 100 } }), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(callCount).toBe(1);
    expect(r.itemsUpserted).toBe(100);
  });

  // ─── multiple projects are each synced independently ──────────────────────
  test("syncs multiple projects accumulating upserted counts", async () => {
    const db = createMemoryIndexDb();

    const issueA = {
      ...FULL_ISSUE,
      key: "PROJ-A-001",
      component: "proj-a:File.java",
      project: "proj-a",
    };
    const issueB = {
      ...FULL_ISSUE,
      key: "PROJ-B-001",
      component: "proj-b:File.java",
      project: "proj-b",
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a", "proj-b"]), { status: 200 });
      }
      if (u.includes("componentKeys=proj-a%2Cproj-b")) {
        return new Response(makeIssuesResponse([issueA, issueB]), { status: 200 });
      }
      if (u.includes("componentKeys=proj-a")) {
        return new Response(makeIssuesResponse([issueA]), { status: 200 });
      }
      return new Response(makeIssuesResponse([issueB]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "sonarqube", 2);
  });

  test("fails the run when the issues response is not JSON", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      // parse_error: ok=true but invalid JSON
      return new Response("not-valid-json", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    await expect(
      sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null),
    ).rejects.toThrow("sonarqube issues: the answer was not JSON");
    expectServiceItemCount(db, "sonarqube", 0);
  });

  // ─── extractIssues: parsed is null/array (asRecord ?? {}) → issues = [] ──
  test("returns zero upserts when issues response body is a JSON array (not record)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      // Valid JSON but array → asRecord returns undefined → root = {} → issues = []
      return new Response(JSON.stringify(["not", "a", "record"]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
  });

  test("an issue without a project is stored under the listed project its component is in", async () => {
    const db = createMemoryIndexDb();
    const { project: _project, ...noProject } = FULL_ISSUE;
    const issue = { ...noProject, key: "COLON-1", component: "com.acme:service:src/main.ts" };
    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["com.acme:service"]), { status: 200 });
      }
      return new Response(makeIssuesResponse([issue]), { status: 200 });
    }) as typeof fetch;

    await makeSyncable().sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    const row = db.query("SELECT metadata FROM item WHERE external_id = 'COLON-1'").get() as {
      metadata: string;
    } | null;
    expect(JSON.parse(row?.metadata ?? "{}")).toMatchObject({
      project_key: "com.acme:service",
      file_path: "src/main.ts",
    });
  });
});
