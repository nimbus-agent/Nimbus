import { expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  describeSonarSyncWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  testConnectorSyncNoop,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import {
  FULL_ISSUE,
  makeComponentsResponse,
  makeIssuesResponse,
  makeSyncable,
  VAULT_WITH_TOKEN,
} from "./testing/sonarqube-sync.test-helpers.ts";

const VAULT_WITH_ORG = createStubVault({
  "sonarqube.token": "sqp_test_token",
  "sonarqube.url": "https://sonarcloud.io",
  "sonarqube.organization": "my-org",
});

// ──────────────────────────────────────────────────────────
// No-op: token missing (line 89 branch: token === "")
// ──────────────────────────────────────────────────────────

testConnectorSyncNoop(
  "no-op when token is missing",
  makeSyncable,
  createStubVault({
    "sonarqube.token": null,
    "sonarqube.url": null,
    "sonarqube.organization": null,
  }),
);

// ──────────────────────────────────────────────────────────
// No-op: token is empty string (line 89 true branch)
// ──────────────────────────────────────────────────────────

testConnectorSyncNoop(
  "no-op when token is empty string",
  makeSyncable,
  createStubVault({
    "sonarqube.token": "  ",
    "sonarqube.url": null,
    "sonarqube.organization": null,
  }),
);

describeSonarSyncWithFetchRestore("sonarqube-sync", () => {
  // ─── happy path: single project, single issue ────────────────────────────
  test("indexes a valid issue and advances cursor", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      callCount += 1;
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["my-project"]), { status: 200 });
      }
      expect(u).toContain("/api/issues/search");
      return new Response(makeIssuesResponse([FULL_ISSUE]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    expect(callCount).toBe(2);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-sonarqube1:");
    expectServiceItemCount(db, "sonarqube", 1);
  });

  // ─── base-url defaults to sonarcloud.io when url is null ─────────────────
  test("uses DEFAULT_API when vault url is null", async () => {
    const db = createMemoryIndexDb();
    let capturedUrl = "";

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      capturedUrl = urlFromFetchInput(input);
      if (capturedUrl.includes("/api/components/search")) {
        return new Response(makeComponentsResponse([]), { status: 200 });
      }
      return new Response(makeIssuesResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "sonarqube.token": "tok",
          "sonarqube.url": null,
          "sonarqube.organization": null,
        }),
        "sonarqube",
      ),
      null,
    );

    expect(capturedUrl).toContain("sonarcloud.io");
  });

  // ─── url strips trailing slashes ─────────────────────────────────────────
  test("strips trailing slashes from base url", async () => {
    const db = createMemoryIndexDb();
    let capturedUrl = "";

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      capturedUrl = urlFromFetchInput(input);
      if (capturedUrl.includes("/api/components/search")) {
        return new Response(makeComponentsResponse([]), { status: 200 });
      }
      return new Response(makeIssuesResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "sonarqube.token": "tok",
          "sonarqube.url": "https://sonar.example.com///",
          "sonarqube.organization": null,
        }),
        "sonarqube",
      ),
      null,
    );

    expect(capturedUrl).toContain("sonar.example.com");
    // The triple trailing slashes from the vault value must have been stripped;
    // the URL must not contain "sonar.example.com///" (only the path separator slash is present).
    expect(capturedUrl).not.toContain("sonar.example.com///");
  });

  // ─── organization query param is included when org is set (line 159) ─────
  test("includes organization param in components query when org is set", async () => {
    const db = createMemoryIndexDb();
    let componentsUrl = "";

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        componentsUrl = u;
        return new Response(makeComponentsResponse([]), { status: 200 });
      }
      return new Response(makeIssuesResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    await sync.sync(syncTestContext(db, VAULT_WITH_ORG, "sonarqube"), null);

    expect(componentsUrl).toContain("organization=my-org");
  });

  // ─── issue with optional fields absent → syncedAt used as modifiedAt ──────
  test("uses syncedAt as modifiedAt when updateDate and creationDate are absent", async () => {
    const db = createMemoryIndexDb();
    const minimalIssue = {
      key: "MIN-001",
      message: "minimal",
      // no updateDate, no creationDate
    };

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      return new Response(makeIssuesResponse([minimalIssue]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const before = Date.now();
    const r = await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);
    const after = Date.now();

    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare(
        "SELECT modified_at FROM item WHERE service = 'sonarqube' AND external_id = 'MIN-001'",
      )
      .get() as { modified_at: number } | undefined;
    // modified_at is stamped at ingestion → it must fall within the [before, after] sync window
    // (a fixed "now - 5s" cutoff is flaky under slow CI).
    expect(row?.modified_at).toBeGreaterThanOrEqual(before);
    expect(row?.modified_at).toBeLessThanOrEqual(after);
    expectServiceItemCount(db, "sonarqube", 1);
  });

  // ─── url field reflects organization in canonicalUrl (line 159 branch) ────
  test("the link names the project, not the organization", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      return new Response(makeIssuesResponse([FULL_ISSUE]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    await sync.sync(syncTestContext(db, VAULT_WITH_ORG, "sonarqube"), null);

    const row = db
      .prepare("SELECT url FROM item WHERE service = 'sonarqube' AND external_id = 'AXZ-001'")
      .get() as { url: string | null } | undefined;
    expect(row?.url).toContain("?id=my-project&");
  });

  // ─── url field without organization ───────────────────────────────────────
  test("canonical url excludes organization when org is not set", async () => {
    const db = createMemoryIndexDb();

    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const u = urlFromFetchInput(input);
      if (u.includes("/api/components/search")) {
        return new Response(makeComponentsResponse(["proj-a"]), { status: 200 });
      }
      return new Response(makeIssuesResponse([FULL_ISSUE]), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    await sync.sync(syncTestContext(db, VAULT_WITH_TOKEN, "sonarqube"), null);

    const row = db
      .prepare("SELECT url FROM item WHERE service = 'sonarqube' AND external_id = 'AXZ-001'")
      .get() as { url: string | null } | undefined;
    expect(row?.url).not.toContain("my-org");
  });

  // ─── existing cursor is returned as-is when sync is no-op ─────────────────
  test("preserves cursor on no-op (token missing) regardless of incoming cursor", async () => {
    const db = createMemoryIndexDb();
    const sync = makeSyncable();
    const r = await sync.sync(
      syncTestContext(
        db,
        createStubVault({
          "sonarqube.token": null,
          "sonarqube.url": null,
          "sonarqube.organization": null,
        }),
        "sonarqube",
      ),
      "some-previous-cursor",
    );
    // syncNoopResult returns incomingCursor as cursor
    expect(r.cursor).toBe("some-previous-cursor");
    expect(r.itemsUpserted).toBe(0);
  });
});
