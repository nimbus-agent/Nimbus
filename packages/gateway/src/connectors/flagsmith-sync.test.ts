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
  feat,
  makeFeaturesPage,
  makeSyncable,
  makeTagsResponse,
  proj,
  STUB_VAULT_WITH_TOKEN,
} from "./testing/flagsmith-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function makeProjectsResponse(projects: unknown[]): string {
  return JSON.stringify(projects);
}
const STUB_VAULT_NO_TOKEN = createStubVault({ "flagsmith.token": null });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describeWithFetchRestore("flagsmith-sync", () => {
  // ─── no-op when token is missing (lines 37-39, branch 43) ─────────────────
  testConnectorSyncNoop("no-op when token missing", makeSyncable, STUB_VAULT_NO_TOKEN);

  // ─── custom api_base is used (branch 43 true: baseRaw !== "") ─────────────
  test("uses custom api_base when provided", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/projects/")) {
        // Return empty project list so sync completes cleanly
        return new Response(makeProjectsResponse([]), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "flagsmith.token": "tok",
          "flagsmith.api_base": "https://my-flagsmith.example.com",
        }),
        "flagsmith",
      ),
      null,
    );
    // No projects → 0 upserted, cursor advances
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-flagsmith1:");
  });

  // ─── default api_base when api_base is empty/missing (branch 43 false) ────
  test("uses default api_base when api_base vault entry is empty", async () => {
    const db = createMemoryIndexDb();
    let seenUrl = "";

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      seenUrl = urlFromFetchInput(input);
      return new Response(makeProjectsResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    await sync.sync(
      syncTestContext(
        db,
        createStubVault({ "flagsmith.token": "tok", "flagsmith.api_base": "" }),
        "flagsmith",
      ),
      null,
    );
    expect(seenUrl).toContain("api.flagsmith.com");
  });

  // ─── happy path: projects + features upserted, cursor set (lines 57–63, 76,
  //     80, 92, 141, 158, 205) ──────────────────────────────────────────────
  test("indexes features from projects and advances cursor", async () => {
    const db = createMemoryIndexDb();
    const projectList = [proj(1, "Alpha"), proj(2, "Beta")];

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(makeProjectsResponse(projectList), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([{ id: 10, label: "core" }]), { status: 200 });
      }
      // features
      return new Response(makeFeaturesPage([feat("dark-mode"), feat("beta-nav")], false), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);

    // 2 projects × 2 features each = 4 upserted
    expect(r.itemsUpserted).toBe(4);
    expect(r.cursor).toContain("nimbus-flagsmith1:");
    expectServiceItemCount(db, "flagsmith", 4);
  });

  // ─── extractArray: bare array (line 54 branch: Array.isArray(parsed) true) ─
  test("extractArray handles bare array from projects response", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        // Bare array — extractArray short-circuits at Array.isArray
        return new Response(JSON.stringify([proj(5, "BareArray")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      return new Response(makeFeaturesPage([feat("flag-a")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractArray: results[] branch (line 59 branch true) ─────────────────
  test("extractArray uses results[] when present and not an array at top", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        // Object with "results" key — extractArray returns root["results"]
        return new Response(JSON.stringify({ results: [proj(6, "ResultsKey")], count: 1 }), {
          status: 200,
        });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      return new Response(makeFeaturesPage([feat("flag-b")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractArray: items[] branch (line 62-63: results not array, items array) ─
  test("extractArray falls back to items[] when results is absent", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        // Object with "items" key, no "results" key
        return new Response(JSON.stringify({ items: [proj(7, "ItemsKey")] }), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      return new Response(makeFeaturesPage([feat("flag-c")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractArray: neither results nor items → empty (branch 63 false) ────
  test("extractArray returns [] when neither results nor items present", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        // Object with unrecognised key — extractArray returns []
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      // Should not be reached for tags/features when projects returns empty
      return new Response("[]", { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    // No projects extracted → 0 upserted, cursor still set
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-flagsmith1:");
  });

  // ─── extractProjects: skips non-object rows (line 75 branch true) ─────────
  test("extractProjects skips non-object entries in projects array", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        // Mix: primitive (skipped), valid project
        return new Response(JSON.stringify(["not-an-object", proj(8, "ValidProj")]), {
          status: 200,
        });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      return new Response(makeFeaturesPage([feat("skip-test")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    // Only the valid project's 1 feature is indexed
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractProjects: skips rows missing id (line 79-80 branch true) ──────
  test("extractProjects skips project rows that lack an id field", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        // Row with no numeric id → skipped; valid row follows
        return new Response(JSON.stringify([{ name: "NoId" }, proj(9, "HasId")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(makeTagsResponse([]), { status: 200 });
      }
      return new Response(makeFeaturesPage([feat("id-test")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractTagMap: non-object tag row skipped (line 91 branch true) ──────
  test("extractTagMap skips non-object tag entries", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(11, "TagSkip")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        // Primitive entries + valid tag
        return new Response(JSON.stringify(["bad-entry", { id: 20, label: "valid-tag" }]), {
          status: 200,
        });
      }
      return new Response(makeFeaturesPage([feat("tagged", { tags: [20] })], false), {
        status: 200,
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── extractTagMap: id or label missing/empty → not added (line 96 branch) ─
  test("extractTagMap skips tag rows missing id or label", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.endsWith("/projects/")) {
        return new Response(JSON.stringify([proj(12, "BadTags")]), { status: 200 });
      }
      if (u.includes("/tags/") || u.includes("/environments/")) {
        return new Response(
          JSON.stringify([
            { label: "no-id" }, // missing id → skipped
            { id: 30 }, // missing label → skipped
            { id: 31, label: "" }, // empty label → skipped
            { id: 32, label: "good" }, // valid
          ]),
          { status: 200 },
        );
      }
      return new Response(makeFeaturesPage([feat("flag-tags")], false), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, STUB_VAULT_WITH_TOKEN, "flagsmith"), null);
    expect(r.itemsUpserted).toBe(1);
  });
});
