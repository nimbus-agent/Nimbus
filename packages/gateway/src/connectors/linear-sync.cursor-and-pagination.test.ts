import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createLinearSyncable } from "./linear-sync.ts";
import { freshSnapCursor, makeLinearResponse } from "./testing/linear-sync.test-helpers.ts";

describeWithFetchRestore("linear-sync", () => {
  // ─── decodeCursor: empty-string cursor returns noop ───────────────────────
  test("empty-string cursor treated as no previous cursor (noop fetch path)", async () => {
    // The cursor "" is treated as null → no previous since → uses floor date.
    // We verify the sync still runs and fetches (no crash, cursor advances).
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse([]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      "", // empty string cursor — decodeCursor line 44 branch
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-lnr1:");
  });

  // ─── decodeCursor: wrong prefix → decoded undefined ───────────────────────
  test("cursor with wrong prefix is decoded as null (falls back to floor date)", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse([]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    // "nimbus-bad:" prefix → decodeNimbusJsonCursorPayload returns undefined → decodeCursor returns null
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      "nimbus-bad:aGVsbG8=",
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-lnr1:");
  });

  // ─── decodeCursor: payload is JSON null ───────────────────────────────────
  test("cursor whose payload decodes to JSON null falls back to floor date", async () => {
    // Build a cursor with the right prefix but payload = null (JSON null)
    const prefix = "nimbus-lnr1:";
    const nullPayload = Buffer.from(JSON.stringify(null), "utf8").toString("base64url");
    const badCursor = prefix + nullPayload;

    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse([]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      badCursor,
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-lnr1:");
  });

  // ─── decodeCursor: payload is a JSON array ────────────────────────────────
  test("cursor whose payload is a JSON array falls back to floor date", async () => {
    const prefix = "nimbus-lnr1:";
    const arrPayload = Buffer.from(JSON.stringify(["not", "an", "object"]), "utf8").toString(
      "base64url",
    );
    const badCursor = prefix + arrPayload;

    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse([]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      badCursor,
    );
    expect(r.cursor).toContain("nimbus-lnr1:");
  });

  // ─── decodeCursor: payload has no "since" field ───────────────────────────
  test("cursor with object payload missing 'since' falls back to floor date", async () => {
    const prefix = "nimbus-lnr1:";
    const noSince = Buffer.from(JSON.stringify({ other: "field" }), "utf8").toString("base64url");
    const badCursor = prefix + noSince;

    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse([]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      badCursor,
    );
    expect(r.cursor).toContain("nimbus-lnr1:");
  });

  // ─── decodeCursor: "since" is empty string ───────────────────────────────
  test("cursor with empty-string 'since' falls back to floor date", async () => {
    const prefix = "nimbus-lnr1:";
    const emptySince = Buffer.from(JSON.stringify({ since: "" }), "utf8").toString("base64url");
    const badCursor = prefix + emptySince;

    const db = createMemoryIndexDb();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse([]), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      badCursor,
    );
    expect(r.cursor).toContain("nimbus-lnr1:");
  });

  // ─── Pagination: hasNextPage=true then false ──────────────────────────────
  test("fetches multiple pages when hasNextPage is true", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      callCount++;
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      const variables = body.variables as Record<string, unknown> | undefined;

      if (callCount === 1) {
        // First page: hasNextPage=true, variables should NOT have "after"
        expect(variables?.["after"]).toBeUndefined();
        return new Response(
          makeLinearResponse(
            [
              {
                id: "uuid-p1",
                identifier: "NIM-P1",
                title: "Page 1 Issue",
                updatedAt: "2026-04-01T10:00:00.000Z",
                url: "https://linear.example/NIM-P1",
              },
            ],
            { hasNextPage: true, endCursor: "cursor-page-2" },
          ),
          { status: 200 },
        );
      }
      // Second page: hasNextPage=false, variables should have "after"
      expect(variables?.["after"]).toBe("cursor-page-2");
      return new Response(
        makeLinearResponse(
          [
            {
              id: "uuid-p2",
              identifier: "NIM-P2",
              title: "Page 2 Issue",
              updatedAt: "2026-04-01T11:00:00.000Z",
              url: "https://linear.example/NIM-P2",
            },
          ],
          { hasNextPage: false, endCursor: null },
        ),
        { status: 200 },
      );
    }) as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      // a fresh snapshot and project attempt, so only the incremental pages are requested and counted here
      freshSnapCursor("2026-01-01T00:00:00.000Z"),
    );
    expect(callCount).toBe(2);
    expect(r.itemsUpserted).toBe(2);
    expect(r.cursor).toContain("nimbus-lnr1:");
    expectServiceItemCount(db, "linear", 2);
  });

  // ─── maxIso: older 'a' vs newer 'b' ─────────────────────────────────────
  test("cursor advances to the latest updatedAt across multiple issues", async () => {
    const db = createMemoryIndexDb();
    // Supply a known cursor (since = 2026-06-01) so maxUpdated starts there.
    // Two issues: one older (2026-06-02), one newer (2026-06-10).
    // maxIso picks the newer one; cursor should encode 2026-06-10.
    const startSince = "2026-06-01T00:00:00.000Z";
    const olderDate = "2026-06-02T10:00:00.000Z";
    const newerDate = "2026-06-10T10:00:00.000Z";

    const prefix = "nimbus-lnr1:";
    const startCursor =
      prefix + Buffer.from(JSON.stringify({ since: startSince }), "utf8").toString("base64url");

    const nodes = [
      {
        id: "uuid-a",
        identifier: "NIM-A",
        title: "Older Issue",
        updatedAt: olderDate,
        url: "https://linear.example/NIM-A",
      },
      {
        id: "uuid-b",
        identifier: "NIM-B",
        title: "Newer Issue",
        updatedAt: newerDate,
        url: "https://linear.example/NIM-B",
      },
    ];
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(makeLinearResponse(nodes), { status: 200 }),
      )) as unknown as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      startCursor,
    );
    expect(r.itemsUpserted).toBe(2);
    // The cursor should encode the newest updatedAt
    expect(r.cursor).toMatch(/^nimbus-lnr1:/);
    const b64 = r.cursor!.slice(prefix.length);
    const payload = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as {
      since: string;
    };
    expect(payload.since).toBe(newerDate);
  });

  // ─── Valid cursor round-trips through sync ────────────────────────────────
  test("resumes from a valid cursor (since is passed as gt variable)", async () => {
    const db = createMemoryIndexDb();
    let capturedGt = "";

    globalThis.fetch = (async (
      _input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      const variables = body.variables as Record<string, unknown> | undefined;
      capturedGt = typeof variables?.["gt"] === "string" ? variables["gt"] : "";
      return new Response(makeLinearResponse([]), { status: 200 });
    }) as typeof fetch;

    const sync = createLinearSyncable({ ensureLinearMcpRunning: async () => {} });

    // Build a valid cursor
    const sinceDateStr = "2026-04-15T08:00:00.000Z";
    const prefix = "nimbus-lnr1:";
    const validCursor =
      prefix +
      Buffer.from(
        JSON.stringify({ since: sinceDateStr, snapAt: Date.now(), projAt: Date.now() }),
        "utf8",
      ).toString("base64url");

    await sync.sync(
      syncTestContext(db, createStubVault({ "linear.api_key": "key" }), "linear"),
      validCursor,
    );
    expect(capturedGt).toBe(sinceDateStr);
  });
});
