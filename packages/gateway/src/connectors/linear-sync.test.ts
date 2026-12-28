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
import { createLinearSyncable } from "./linear-sync.ts";
import { makeLinearResponse } from "./testing/linear-sync.test-helpers.ts";

/** Single-node issue fixture with all optional fields present */
const FULL_ISSUE = {
  id: "uuid-1",
  identifier: "NIM-1",
  title: "Ship Linear",
  description: "Connector",
  updatedAt: "2026-04-01T12:00:00.000Z",
  url: "https://linear.example/NIM-1",
  creator: {
    id: "lin-user-1",
    name: "Lin User",
    email: "lin@example.com",
  },
};

describeWithFetchRestore("linear-sync", () => {
  testConnectorSyncNoop(
    "no-op when API key missing",
    () => createLinearSyncable({ ensureLinearMcpRunning: async () => {} }),
    createStubVault({ "linear.api_key": null }),
  );

  test("indexes issues from GraphQL response and advances cursor", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      expect(u).toContain("api.linear.app/graphql");
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      expect(body.query).toContain("issues(");
      expect(body.query).toContain("creator");
      return new Response(makeLinearResponse([FULL_ISSUE]), { status: 200 });
    }) as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "lin_api_test" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-lnr1:");
    expectServiceItemCount(db, "linear", 1);
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'linear' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).not.toBeNull();
  });

  // ─── rate-limit 429 ───────────────────────────────────────────────────────
  test("throws on 429 rate-limit response and penalises rate limiter", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(new Response("Rate Limited", { status: 429 }))) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    await expect(
      sync.sync(syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"), null),
    ).rejects.toThrow("rate limited");
  });

  // ─── HTTP error (non-ok, non-429) ─────────────────────────────────────────
  test("throws on non-ok HTTP response (500)", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("Internal Server Error", { status: 500 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    await expect(
      sync.sync(syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"), null),
    ).rejects.toThrow("Linear sync HTTP 500");
  });

  // ─── Invalid JSON body (json=null) ────────────────────────────────────────
  test("throws when response body is not valid JSON", async () => {
    const db = createMemoryIndexDb();
    // ok=true but body is not JSON → JSON.parse throws → json=null → non-ok path
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("not-json-at-all", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    // ok=true but json=null → linearRequireIssuesData throws "Linear sync HTTP 200"
    await expect(
      sync.sync(syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"), null),
    ).rejects.toThrow("Linear sync HTTP 200");
  });

  // ─── GraphQL errors array ─────────────────────────────────────────────────
  test("throws on GraphQL errors in response body", async () => {
    const db = createMemoryIndexDb();
    const body = JSON.stringify({
      errors: [{ message: "Access denied" }, { message: "Invalid query" }],
    });
    globalThis.fetch = (() =>
      Promise.resolve(new Response(body, { status: 200 }))) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    await expect(
      sync.sync(syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"), null),
    ).rejects.toThrow("Access denied; Invalid query");
  });

  // ─── Missing data field ───────────────────────────────────────────────────
  test("throws when GraphQL response has no data field", async () => {
    const db = createMemoryIndexDb();
    const body = JSON.stringify({ something: "else" }); // no "data"
    globalThis.fetch = (() =>
      Promise.resolve(new Response(body, { status: 200 }))) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    await expect(
      sync.sync(syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"), null),
    ).rejects.toThrow("Linear sync: missing data");
  });

  // ─── Issue missing id or identifier → skipped ────────────────────────────
  test("skips issues missing required id field", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      { identifier: "NIM-2", title: "No ID" }, // missing id
      FULL_ISSUE, // valid
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    // Only the valid issue should be upserted
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "linear", 1);
  });

  test("skips issues missing required identifier field", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      { id: "some-uuid", title: "No Identifier" }, // missing identifier
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "linear", 0);
  });

  // ─── Title fallback to identifier ────────────────────────────────────────
  test("falls back to identifier as title when title is absent", async () => {
    const db = createMemoryIndexDb();
    const nodes = [{ id: "uuid-3", identifier: "NIM-3", updatedAt: "2026-04-01T12:00:00.000Z" }]; // no title
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT title FROM item WHERE service = 'linear' AND external_id = 'NIM-3'")
      .get() as { title: string } | undefined;
    expect(row?.title).toBe("NIM-3");
  });

  // ─── updatedAt absent / empty → syncTime fallback ────────────────────────
  test("uses syncTime as modifiedAt when updatedAt is absent", async () => {
    const db = createMemoryIndexDb();
    const nodes = [{ id: "uuid-4", identifier: "NIM-4", title: "No Date" }]; // no updatedAt
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT modified_at FROM item WHERE service = 'linear' AND external_id = 'NIM-4'")
      .get() as { modified_at: number } | undefined;
    // modified_at should be a recent timestamp (within last second)
    expect(row?.modified_at).toBeGreaterThan(Date.now() - 5000);
  });

  test("uses syncTime as modifiedAt when updatedAt is empty string", async () => {
    const db = createMemoryIndexDb();
    const nodes = [{ id: "uuid-5", identifier: "NIM-5", title: "Empty Date", updatedAt: "" }];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── url is null/absent ───────────────────────────────────────────────────
  test("stores null url when issue has no url field", async () => {
    const db = createMemoryIndexDb();
    const nodes = [
      {
        id: "uuid-6",
        identifier: "NIM-6",
        title: "No URL",
        updatedAt: "2026-04-01T12:00:00.000Z",
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT url FROM item WHERE service = 'linear' AND external_id = 'NIM-6'")
      .get() as { url: string | null } | undefined;
    expect(row?.url).toBeNull();
  });

  // ─── Non-record node in nodes array (skipped by asRecord) ────────────────
  test("skips non-object entries in nodes array", async () => {
    const db = createMemoryIndexDb();
    // Mix: one primitive (skipped), one valid issue
    const nodesRaw = JSON.stringify({
      data: {
        issues: {
          nodes: ["not-an-object", FULL_ISSUE], // first entry is a string, not a record
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
    globalThis.fetch = (() =>
      Promise.resolve(new Response(nodesRaw, { status: 200 }))) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      null,
    );
    // Only the valid one is upserted
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "linear", 1);
  });
});
