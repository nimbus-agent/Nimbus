import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSentrySyncable } from "../../../src/connectors/sentry-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  CURSOR_V2_PREFIX,
  ENSURE_MCP,
  encodeCursor,
  ISSUES_PAGE1_RE,
  ISSUES_PAGE2_RE,
  ISSUES_RE,
  PROJECTS_DEFAULT_RE,
  sentryIssue,
} from "./sentry-sync.test-helpers.ts";

describe("sentry-sync — issue pass", () => {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    await fixture.vault.set("sentry.auth_token", "sentry-stub-token");
    await fixture.vault.set("sentry.org_slug", "test-org");
    fixture.fetchMock.respond("GET", PROJECTS_DEFAULT_RE, []);
  });

  afterEach(() => {
    fixture.cleanup();
  });

  test("indexes issues as sentry:error_issue with a null author", async () => {
    fixture.fetchMock.respond("GET", ISSUES_RE, [sentryIssue("1", "2026-08-01T00:00:00.000Z")], {
      headers: { "content-type": "application/json" },
    });
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const row = fixture.db
      .query<{ type: string; author_id: string | null; external_id: string }, []>(
        "SELECT type, author_id, external_id FROM item WHERE service = 'sentry' AND type = 'error_issue'",
      )
      .get();
    expect(row?.type).toBe("error_issue");
    expect(row?.external_id).toBe("1");
    expect(row?.author_id).toBeNull();
  });

  // THE STATUS GUARD. The API default is is:unresolved, which would drop these.
  test("sends a lastSeen query with no is: term, and never statsPeriod", async () => {
    fixture.fetchMock.respond("GET", ISSUES_RE, [], {
      headers: { "content-type": "application/json" },
    });
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const call = fixture.fetchMock.calls.find((c) => c.url.includes("/issues/"));
    const url = new URL(call?.url ?? "https://x/");
    expect(url.searchParams.get("query")).toBe("lastSeen:-30d");
    expect(url.searchParams.get("query")).not.toContain("is:");
    expect(url.searchParams.get("statsPeriod")).toBeNull();
    expect(url.searchParams.get("collapse")).toBe("stats");
    expect(url.searchParams.get("sort")).toBe("date");
  });

  // THE TERMINATION GUARD. Sentry sends rel="next" on the last page too.
  test("stops paginating when the next link declares results=false", async () => {
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE1_RE,
      [sentryIssue("1", "2026-08-02T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<https://sentry.io/api/0/organizations/test-org/issues/?cursor=C2>; rel="next"; results="true"',
        },
      },
    );
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE2_RE,
      [sentryIssue("2", "2026-08-01T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<https://sentry.io/api/0/organizations/test-org/issues/?cursor=C3>; rel="next"; results="false"',
        },
      },
    );
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const issueCalls = fixture.fetchMock.calls.filter((c) => c.url.includes("/issues/"));
    expect(issueCalls).toHaveLength(2);
    const ids = fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE type = 'error_issue' ORDER BY external_id",
      )
      .all()
      .map((r) => r.external_id);
    expect(ids).toEqual(["1", "2"]);
  });

  test("skips (not stops) once a row is at or below the stored cursor", async () => {
    const cursor =
      CURSOR_V2_PREFIX +
      Buffer.from(
        JSON.stringify({ lastSeenMs: Date.parse("2026-08-01T12:00:00.000Z") }),
        "utf8",
      ).toString("base64url");
    fixture.fetchMock.respond(
      "GET",
      ISSUES_RE,
      [
        sentryIssue("new", "2026-08-02T00:00:00.000Z"),
        sentryIssue("old", "2026-07-01T00:00:00.000Z"),
      ],
      { headers: { "content-type": "application/json" } },
    );
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      cursor,
    );
    const ids = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id);
    expect(ids).toEqual(["new"]);
  });

  // THE LEGACY CURSOR. Every existing install has one persisted.
  test("a legacy nimbus-sentry1 cursor is treated as a cold start", async () => {
    fixture.fetchMock.respond("GET", ISSUES_RE, [], {
      headers: { "content-type": "application/json" },
    });
    const legacy = `nimbus-sentry1:${Buffer.from(JSON.stringify({ pass: 1 }), "utf8").toString("base64url")}`;
    const res = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      legacy,
    );
    const call = fixture.fetchMock.calls.find((c) => c.url.includes("/issues/"));
    expect(new URL(call?.url ?? "https://x/").searchParams.get("query")).toBe("lastSeen:-30d");
    expect(res.cursor?.startsWith(CURSOR_V2_PREFIX)).toBe(true);
  });

  // THE MIS-SCOPED TOKEN. project:read lists projects but 403s on issues.
  test("a 403 on the issue pass indexes nothing and leaves the cursor unadvanced", async () => {
    const cursor =
      CURSOR_V2_PREFIX +
      Buffer.from(JSON.stringify({ lastSeenMs: 1_600_000_000_000 }), "utf8").toString("base64url");
    fixture.fetchMock.respond("GET", ISSUES_RE, { detail: "forbidden" }, { status: 403 });
    const res = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      cursor,
    );
    expect(res.cursor).toBe(cursor);
    const n = fixture.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM item WHERE type = 'error_issue'")
      .get();
    expect(n?.n).toBe(0);
  });

  // A stronger companion to the 403 test above: the single-page case above
  // can't distinguish `ok: false` from a hypothetical `ok: true` regression,
  // because when nothing was indexed, re-deriving the cursor from the already-
  // decoded incoming value and echoing that same incoming value byte-for-byte
  // coincide. Real partial progress (page 1 indexes something, THEN page 2
  // 403s) breaks that coincidence: a correct implementation must still discard
  // page 1's advance and echo the pre-sync cursor.
  test("a 403 on page 2, after page 1 indexed real progress, still discards that progress", async () => {
    const cursor =
      CURSOR_V2_PREFIX +
      Buffer.from(JSON.stringify({ lastSeenMs: 1_600_000_000_000 }), "utf8").toString("base64url");
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE1_RE,
      [sentryIssue("1", "2026-08-02T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<https://sentry.io/api/0/organizations/test-org/issues/?cursor=C2>; rel="next"; results="true"',
        },
      },
    );
    fixture.fetchMock.respond("GET", ISSUES_PAGE2_RE, { detail: "forbidden" }, { status: 403 });
    const res = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      cursor,
    );
    expect(res.cursor).toBe(cursor);
    const n = fixture.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM item WHERE type = 'error_issue'")
      .get();
    // Page 1's row is indexed (the upsert already happened before page 2 was
    // even fetched) — it is the CURSOR that must not advance past it.
    expect(n?.n).toBe(1);
  });

  test("honours historyFloorMs on a cold start", async () => {
    fixture.fetchMock.respond("GET", ISSUES_RE, [], {
      headers: { "content-type": "application/json" },
    });
    const floor = Date.now() - 120 * 86_400_000;
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full", historyFloorMs: floor },
      null,
    );
    const call = fixture.fetchMock.calls.find((c) => c.url.includes("/issues/"));
    const q = new URL(call?.url ?? "https://x/").searchParams.get("query") ?? "";
    expect(q).toMatch(/^lastSeen:-1[12]\dd$/);
  });

  // ===========================================================================
  // ROUND 2, IMPORTANT: an established cursor must shrink the request window,
  // or a caught-up connector re-walks the full 30-day window every tick for
  // zero upserts (skip-not-stop still fetches/parses/maps rows it won't index).
  // ===========================================================================

  test("an established, caught-up cursor issues one request with a shrunken window, not the full 30d", async () => {
    const lastSeenMs = Date.now() - 2 * 86_400_000; // recent: 2 days ago
    const cursor = encodeCursor({ lastSeenMs });
    fixture.fetchMock.respond("GET", ISSUES_RE, [], {
      headers: { "content-type": "application/json" }, // no Link header: one page only
    });
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      cursor,
    );
    const issueCalls = fixture.fetchMock.calls.filter((c) => c.url.includes("/issues/"));
    expect(issueCalls).toHaveLength(1);
    const q = new URL(issueCalls[0]?.url ?? "https://x/").searchParams.get("query") ?? "";
    expect(q).not.toBe("lastSeen:-30d");
    const days = Number((/^lastSeen:-(\d+)d$/.exec(q) ?? [])[1] ?? Number.NaN);
    expect(days).toBeGreaterThan(0);
    expect(days).toBeLessThan(10); // well short of the 30-day floor
  });

  // Dedicated to this fix, distinct from the pre-existing status-guard test:
  // confirms the shrink applies ONLY to an established cursor, never a cold
  // start — a cold start has no `prev.lastSeenMs` to derive a window from.
  test("a cold start (no cursor) still requests the full lastSeen:-30d window", async () => {
    fixture.fetchMock.respond("GET", ISSUES_RE, [], {
      headers: { "content-type": "application/json" },
    });
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const call = fixture.fetchMock.calls.find((c) => c.url.includes("/issues/"));
    const q = new URL(call?.url ?? "https://x/").searchParams.get("query") ?? "";
    expect(q).toBe("lastSeen:-30d");
  });

  test("a row with an unparseable lastSeen is skipped, not defaulted", async () => {
    fixture.fetchMock.respond(
      "GET",
      ISSUES_RE,
      [
        { id: "bad", title: "x", lastSeen: "nope" },
        sentryIssue("good", "2026-08-01T00:00:00.000Z"),
      ],
      { headers: { "content-type": "application/json" } },
    );
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const ids = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id);
    expect(ids).toEqual(["good"]);
  });

  test("stops at the page budget", async () => {
    fixture.fetchMock.respond("GET", ISSUES_RE, [sentryIssue("1", "2026-08-02T00:00:00.000Z")], {
      headers: {
        "content-type": "application/json",
        Link: '<https://sentry.io/api/0/organizations/test-org/issues/?cursor=CN>; rel="next"; results="true"',
      },
    });
    const res = await createSentrySyncable({ ...ENSURE_MCP, maxPagesPerSync: 2 }).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    expect(fixture.fetchMock.calls.filter((c) => c.url.includes("/issues/"))).toHaveLength(2);
    expect(res.hasMore).toBe(true);
  });
});
