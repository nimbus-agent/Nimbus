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
  makeFactory,
  makeOrgsResponse,
  makeProjectsResponse,
} from "./testing/snyk-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Main suite (fetch-intercepted)
// ---------------------------------------------------------------------------

describeWithFetchRestore("snyk-sync", () => {
  // ── orgs HTTP error ────────────────────────────────────────────────────────
  test("returns http_error cursor advance when /v1/orgs returns non-2xx", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(new Response("Unauthorized", { status: 401 }))) as unknown as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    // http_error → syncPassCursorHttpEmpty → itemsUpserted 0, cursor advances
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-snyk1:");
  });

  // ── orgs parse error ───────────────────────────────────────────────────────
  test("returns parse_error cursor advance when /v1/orgs body is not JSON", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("not-json", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      )) as unknown as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    // parse_error → syncPassCursorParseEmpty → itemsUpserted 0
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-snyk1:");
  });

  // ── extractOrgIds: orgs field is not an array → return [] (line 62) ────────
  test("returns 0 items when orgs field in response is not an array", async () => {
    const db = createMemoryIndexDb();
    // orgs is an object, not an array → !Array.isArray(orgs) → return []
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ orgs: { not: "array" } }), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "snyk", 0);
    expect(r.cursor).toContain("nimbus-snyk1:");
  });

  // ── extractOrgIds: asRecord(parsed) returns undefined (line 59 ?? branch) ──
  test("handles orgs response whose root is not an object (null parsed)", async () => {
    const db = createMemoryIndexDb();
    // JSON null → asRecord returns undefined → ?? {} → orgs undefined → not array → []
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify(null), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  // ── ingestProjectIssues: issues endpoint returns http_error (line 119,120) ──
  test("handles http_error from aggregated-issues endpoint (line 119-120)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/v1/orgs")) {
        return new Response(makeOrgsResponse([{ id: "org-1" }]), { status: 200 });
      }
      if (u.includes("/projects") && !u.includes("aggregated-issues")) {
        return new Response(makeProjectsResponse([{ id: "proj-1" }]), { status: 200 });
      }
      // aggregated-issues returns 403
      return new Response("Forbidden", { status: 403 });
    }) as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    // http_error on issues → upserted 0 for that project → total 0
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "snyk", 0);
    expect(r.cursor).toContain("nimbus-snyk1:");
  });

  // ── ingestProjectIssues: issues endpoint returns parse_error (line 119,120) ─
  test("handles parse_error from aggregated-issues endpoint (line 119 parse_error branch)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/v1/orgs")) {
        return new Response(makeOrgsResponse([{ id: "org-1" }]), { status: 200 });
      }
      if (u.includes("/projects") && !u.includes("aggregated-issues")) {
        return new Response(makeProjectsResponse([{ id: "proj-1" }]), { status: 200 });
      }
      // invalid JSON body with 200
      return new Response("{{bad json}}", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }) as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "snyk", 0);
  });

  // ── ingestOrgProjects: projects endpoint returns http_error (line 145,146) ──
  test("handles http_error from /projects endpoint (line 145-146)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/v1/orgs")) {
        return new Response(makeOrgsResponse([{ id: "org-1" }]), { status: 200 });
      }
      // projects endpoint returns 500
      return new Response("Internal Server Error", { status: 500 });
    }) as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    // http_error on projects → upserted 0
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "snyk", 0);
    expect(r.cursor).toContain("nimbus-snyk1:");
  });

  // ── ingestOrgProjects: projects endpoint returns parse_error (line 145) ──────
  test("handles parse_error from /projects endpoint (line 145 parse_error branch)", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/v1/orgs")) {
        return new Response(makeOrgsResponse([{ id: "org-1" }]), { status: 200 });
      }
      // projects endpoint returns 200 but invalid JSON
      return new Response("not-json-at-all", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }) as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "snyk", 0);
  });

  // ── extractIssues: issues field is not an array (line 101 else branch) ───────
  test("returns empty issues list when issues field is not an array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/v1/orgs")) {
        return new Response(makeOrgsResponse([{ id: "org-1" }]), { status: 200 });
      }
      if (u.includes("/projects") && !u.includes("aggregated-issues")) {
        return new Response(makeProjectsResponse([{ id: "proj-1" }]), { status: 200 });
      }
      // issues field is a string (not array) → extractIssues returns []
      return new Response(JSON.stringify({ issues: "not-an-array" }), { status: 200 });
    }) as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  // ── extractIssues: root is not an object (line 99 ?? branch) ─────────────────
  test("handles aggregated-issues response where root is null", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/v1/orgs")) {
        return new Response(makeOrgsResponse([{ id: "org-1" }]), { status: 200 });
      }
      if (u.includes("/projects") && !u.includes("aggregated-issues")) {
        return new Response(makeProjectsResponse([{ id: "proj-1" }]), { status: 200 });
      }
      // root is JSON null → asRecord returns undefined → ?? {} → issues undefined → []
      return new Response(JSON.stringify(null), { status: 200 });
    }) as typeof fetch;

    const sync = makeFactory();
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
  });
});
