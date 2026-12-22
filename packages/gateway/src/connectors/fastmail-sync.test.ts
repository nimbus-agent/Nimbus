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
  makeEmail,
  makeEmailsResponse,
  makeSession,
  makeSyncable,
  tokenVault,
  twoCallFetch,
} from "./testing/fastmail-sync.test-helpers.ts";

// ─── Tests ────────────────────────────────────────────────────────────────────

describeWithFetchRestore("fastmail-sync", () => {
  // ─── Missing credentials → noop ────────────────────────────────────────────
  testConnectorSyncNoop(
    "no-op when api_token is missing",
    makeSyncable,
    createStubVault({ "fastmail.api_token": null }),
  );

  testConnectorSyncNoop(
    "no-op when api_token is empty string",
    makeSyncable,
    createStubVault({ "fastmail.api_token": "" }),
  );

  // ─── loadCreds: base_url present with trailing slash ────────────────────────
  test("trims trailing slash from custom base_url", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "fastmail.api_token": "tok",
      "fastmail.base_url": "https://custom.fastmail.example/",
    });
    const urls: string[] = [];
    let callCount = 0;
    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      urls.push(urlFromFetchInput(input));
      callCount++;
      return callCount === 1
        ? new Response(
            JSON.stringify(makeSession({ apiUrl: "https://custom.fastmail.example/jmap/api/" })),
            { status: 200 },
          )
        : new Response(JSON.stringify(makeEmailsResponse([])), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, vault, "fastmail"), null);
    expect(r.cursor).toContain("nimbus-fastmail1:");
    // The trailing slash in base_url must be trimmed → session endpoint has no `//`.
    expect(urls[0]).toBe("https://custom.fastmail.example/jmap/session");
  });

  // ─── loadCreds: base_url absent → uses DEFAULT_BASE_URL ────────────────────
  test("uses default base URL when base_url vault entry is absent", async () => {
    const db = createMemoryIndexDb();
    const urls: string[] = [];
    let callCount = 0;
    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      urls.push(urlFromFetchInput(input));
      callCount++;
      return callCount === 1
        ? new Response(JSON.stringify(makeSession()), { status: 200 })
        : new Response(JSON.stringify(makeEmailsResponse([])), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    // base_url absent → DEFAULT_BASE_URL (api.fastmail.com) is used for the session endpoint.
    expect(urls[0]).toBe("https://api.fastmail.com/jmap/session");
  });

  // ─── Session HTTP error → syncPassCursorHttpEmpty ───────────────────────────
  test("returns http-empty cursor when session endpoint returns HTTP error", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(new Response("Unauthorized", { status: 401 }))) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
    expectServiceItemCount(db, "fastmail", 0);
  });

  // ─── Session parse error → syncPassCursorParseEmpty ────────────────────────
  test("returns parse-empty cursor when session response is not JSON", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("not-json-at-all", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
  });

  // ─── Session returns non-object (null JSON) → parse-empty ──────────────────
  test("returns parse-empty when session body parses to JSON null", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(new Response("null", { status: 200 }))) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
  });

  // ─── Session missing apiUrl → parse-empty ──────────────────────────────────
  test("returns parse-empty when session has no apiUrl", async () => {
    const db = createMemoryIndexDb();
    // Session without apiUrl
    const badSession = {
      primaryAccounts: { "urn:ietf:params:jmap:mail": "acct-123" },
      // no apiUrl
    };
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify(badSession), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
  });

  // ─── Session missing primaryAccounts → parse-empty ─────────────────────────
  test("returns parse-empty when session has no primaryAccounts", async () => {
    const db = createMemoryIndexDb();
    const badSession = { apiUrl: "https://api.fastmail.com/jmap" };
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify(badSession), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
  });

  // ─── Session missing accountId for mail capability → parse-empty ───────────
  test("returns parse-empty when session primaryAccounts lacks mail capability key", async () => {
    const db = createMemoryIndexDb();
    const badSession = {
      apiUrl: "https://api.fastmail.com/jmap",
      primaryAccounts: {
        "urn:ietf:params:jmap:core": "acct-core", // mail capability absent
      },
    };
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify(badSession), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
  });

  // ─── Email query HTTP error → syncPassCursorHttpEmpty ──────────────────────
  test("returns http-empty cursor when email query returns HTTP error", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = twoCallFetch(makeSession(), {}, 200, 503);

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
    expectServiceItemCount(db, "fastmail", 0);
  });

  // ─── Email query parse error → syncPassCursorParseEmpty ────────────────────
  test("returns parse-empty cursor when email query response is not JSON", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;
    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      _init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      callCount++;
      if (callCount === 1) {
        return new Response(JSON.stringify(makeSession()), { status: 200 });
      }
      return new Response("not-json", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
  });

  // ─── Happy path: single email upserted ─────────────────────────────────────
  test("indexes a single email on happy path and advances cursor", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([makeEmail()]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-fastmail1:");
    expectServiceItemCount(db, "fastmail", 1);
  });

  // ─── Happy path: multiple emails ───────────────────────────────────────────
  test("indexes multiple emails and counts them all", async () => {
    const db = createMemoryIndexDb();
    const emails = [
      makeEmail({ id: "e1", messageId: ["<m1@x.com>"] }),
      makeEmail({ id: "e2", messageId: ["<m2@x.com>"] }),
      makeEmail({ id: "e3", messageId: ["<m3@x.com>"] }),
    ];
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse(emails));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(3);
    expectServiceItemCount(db, "fastmail", 3);
  });

  // ─── extractEmails: no methodResponses → 0 emails ──────────────────────────
  test("returns 0 upserts when response has no methodResponses array", async () => {
    const db = createMemoryIndexDb();
    const noResponses = { something: "else" };
    globalThis.fetch = twoCallFetch(makeSession(), noResponses);

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "fastmail", 0);
  });

  // ─── extractEmails: no "Email/get" entry → 0 emails ────────────────────────
  test("returns 0 upserts when methodResponses has no Email/get entry", async () => {
    const db = createMemoryIndexDb();
    const noEmailGet = {
      methodResponses: [
        ["Email/query", { ids: [] }, "q"],
        // no Email/get
      ],
    };
    globalThis.fetch = twoCallFetch(makeSession(), noEmailGet);

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "fastmail", 0);
  });

  // ─── extractEmails: Email/get entry with non-array list → 0 ─────────────────
  test("returns 0 upserts when Email/get list is not an array", async () => {
    const db = createMemoryIndexDb();
    const badList = {
      methodResponses: [["Email/get", { list: "not-an-array" }, "e"]],
    };
    globalThis.fetch = twoCallFetch(makeSession(), badList);

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── cursor is passed through on each call ──────────────────────────────────
  test("returns a fastmail cursor on success regardless of input cursor", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([]));

    const sync = makeSyncable();
    // Pass an existing cursor — it's stored but fastmail always returns pass1Cursor
    const r = await sync.sync(
      syncTestContext(db, tokenVault(), "fastmail"),
      "nimbus-fastmail1:previous",
    );
    expect(r.cursor).toContain("nimbus-fastmail1:");
    expect(r.itemsUpserted).toBe(0);
  });

  // ─── Authorization header is sent ───────────────────────────────────────────
  test("sends Bearer token in Authorization header for session and query", async () => {
    const db = createMemoryIndexDb();
    const capturedHeaders: string[] = [];
    let callCount = 0;
    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      callCount++;
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.["Authorization"]) {
        capturedHeaders.push(headers["Authorization"]);
      }
      if (callCount === 1) {
        return new Response(JSON.stringify(makeSession()), { status: 200 });
      }
      return new Response(JSON.stringify(makeEmailsResponse([makeEmail()])), { status: 200 });
    }) as typeof fetch;

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault("my-secret-token"), "fastmail"), null);
    expect(capturedHeaders.length).toBeGreaterThanOrEqual(2);
    for (const h of capturedHeaders) {
      expect(h).toBe("Bearer my-secret-token");
    }
    // Vault non-leak: the secret token must never escape into the returned cursor
    // or any persisted item row (title/body/metadata/url).
    expect(r.cursor ?? "").not.toContain("my-secret-token");
    const rows = db
      .query(`SELECT title, body_preview, metadata, url, canonical_url FROM item`)
      .all() as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toContain("my-secret-token");
    }
  });

  // ─── extractEmails: methodResponses entries that are not arrays are skipped ──
  test("skips non-array methodResponse entries when extracting emails", async () => {
    const db = createMemoryIndexDb();
    const response = {
      methodResponses: ["not-an-array-entry", ["Email/get", { list: [makeEmail()] }, "e"]],
    };
    globalThis.fetch = twoCallFetch(makeSession(), response);

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── Empty email list → 0 upserts but cursor advances ───────────────────────
  test("returns success cursor with 0 upserts for empty email list", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = twoCallFetch(makeSession(), makeEmailsResponse([]));

    const sync = makeSyncable();
    const r = await sync.sync(syncTestContext(db, tokenVault(), "fastmail"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-fastmail1:");
    expectServiceItemCount(db, "fastmail", 0);
  });
});
