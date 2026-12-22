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
  // ─── projects endpoint http_error → syncPassCursorHttpEmpty (lines 187,188) ─
  test("returns http_error result when components fetch fails with non-ok status", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(new Response("Forbidden", { status: 403 }))) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-sonarqube1:");
    expectServiceItemCount(db, "sonarqube", 0);
  });

  // ─── projects endpoint http_error preserves incoming cursor ───────────────
  test("returns incoming cursor when components fetch returns http_error and cursor is non-null", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(new Response("Server Error", { status: 500 }))) as unknown as typeof fetch;

    const sync = makeSyncable();
    const incoming = "nimbus-sonarqube1:prev";
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), incoming);

    // syncPassCursorHttpEmpty: returns incomingCursor when non-null
    expect(r.cursor).toBe(incoming);
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── projects endpoint parse_error → syncPassCursorParseEmpty (line 188) ──
  test("returns parse_error result when components response is not valid JSON", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("not-json", { status: 200, headers: { "Content-Type": "text/plain" } }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-sonarqube1:");
    expectServiceItemCount(db, "sonarqube", 0);
  });

  // ─── empty projects list → zero upserts ──────────────────────────────────
  test("zero upserts when projects list is empty", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeComponentsResponse([]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-sonarqube1:");
  });

  // ─── issues endpoint http_error (line 122: outcome.kind !== "ok" → break) ─
  test("breaks out of page loop when issues endpoint returns http_error", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      // issues endpoint → 500
      return new Response("Internal Server Error", { status: 500 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-sonarqube1:");
    expectServiceItemCount(db, "sonarqube", 0);
  });

  // ─── malformed issue (no key) → skipped (line 148 mapped === null) ────────
  test("skips issues missing required key field", async () => {
    const db = createMemoryIndexDb();
    const badIssue = { message: "No key here", severity: "MAJOR" }; // no key

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      return new Response(makeIssuesResponse([badIssue, FULL_ISSUE]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    // Only the valid FULL_ISSUE is upserted; badIssue is skipped
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "sonarqube", 1);
  });

  // ─── non-object in issues array → skipped (mapped === null) ───────────────
  test("skips non-object entries in issues array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      // Mix: non-object primitive (null) and valid issue
      const body = JSON.stringify({
        issues: [null, "string-not-object", FULL_ISSUE],
        paging: { total: 3, pageIndex: 1, pageSize: 100 },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    // null and string are skipped; only FULL_ISSUE upserted
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "sonarqube", 1);
  });

  // ─── extractProjectKeys: non-array components → empty (line 45 true) ──────
  test("returns zero projects when components field is not an array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        // components is an object, not array
        return new Response(JSON.stringify({ components: { notAnArray: true } }), { status: 200 });
      }
      return new Response(makeIssuesResponse([FULL_ISSUE]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "sonarqube", 0);
  });

  // ─── extractProjectKeys: parsed is not a record → root = {} (line 43) ─────
  test("handles non-record components response (null parsed)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        // Valid JSON but top-level is an array (asRecord returns undefined → root = {})
        return new Response(JSON.stringify(["not", "a", "record"]), { status: 200 });
      }
      return new Response(makeIssuesResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
  });

  // ─── extractProjectKeys: component entry is non-object → skipped (line 51) ─
  test("skips non-object entries in components array", async () => {
    const db = createMemoryIndexDb();
    let issueCallCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        // Mix: primitive (skipped) + valid object + object with empty key (skipped)
        return new Response(
          JSON.stringify({
            components: [
              "not-an-object",
              null,
              { key: "" }, // empty key — stringField returns "" → condition fails
              { key: "valid-proj" },
            ],
          }),
          { status: 200 },
        );
      }
      issueCallCount += 1;
      return new Response(makeIssuesResponse([FULL_ISSUE]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    // Only "valid-proj" passes → 1 issues call
    expect(issueCallCount).toBe(1);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractIssues: issues not an array → [] (line 65 false branch) ──────
  test("handles response where issues field is not an array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      // issues is an object, not array
      return new Response(
        JSON.stringify({
          issues: { notAnArray: true },
          paging: { total: 0, pageIndex: 1, pageSize: 100 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "sonarqube", 0);
  });
});
